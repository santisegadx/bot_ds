require('dotenv').config();
const express = require('express');
const { Client, GatewayIntentBits, PermissionsBitField } = require('discord.js');
const { Player, QueryType, QueueRepeatMode, Track, Playlist, Util, onBeforeCreateStream } = require('discord-player');
const { entersState, VoiceConnectionStatus } = require('discord-voip');
const { YoutubeExtractor, getInnertube } = require('discord-player-youtubei');
const youtubei_js = require('youtubei.js');
const { SpotifyExtractor, AppleMusicExtractor } = require('@discord-player/extractor');

// ==========================================
// 0. Servidor Web para Render (Keep-Alive)
// ==========================================
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
    res.send('🎵 Bot de música activo y funcionando 24/7 en Render');
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Servidor HTTP escuchando en 0.0.0.0:${PORT}`);
});

// Prevención de caídas globales en Render por promesas no capturadas o errores de red
process.on('unhandledRejection', (reason) => {
    console.error('⚠️ [Unhandled Rejection]:', reason);
});
process.on('uncaughtException', (error) => {
    console.error('❌ [Uncaught Exception]:', error);
});

// ==========================================
// 1. Corrección y calibración de Extractores
// ==========================================
// Parche para SpotifyExtractor: asegura el reconocimiento de URLs de Spotify y
// no intercepta búsquedas generales por texto cuando no hay credenciales API.
const origSpotifyValidate = SpotifyExtractor.prototype.validate;
SpotifyExtractor.prototype.validate = async function (query, type) {
    if (typeof query !== 'string') return false;
    const isSpotifyUrl = /https?:\/\/(?:open|play)\.spotify\.com\/(?:intl-[a-zA-Z]+\/)?(?:tracks?|playlist|album|artist)\/[a-zA-Z0-9]+/i.test(query);
    if (isSpotifyUrl) return true;
    if (type === QueryType.SPOTIFY_SONG || type === QueryType.SPOTIFY_PLAYLIST || type === QueryType.SPOTIFY_ALBUM) {
        return true;
    }
    // Si no hay credenciales de Spotify configuradas, dejamos que las búsquedas por texto vayan a YouTube
    if (!this.internal?.credentials?.clientId && (type === QueryType.AUTO || type === QueryType.AUTO_SEARCH)) {
        return false;
    }
    return origSpotifyValidate.call(this, query, type);
};

// Instrumentación con logs detallados para SpotifyExtractor
const origSpotifyStream = SpotifyExtractor.prototype.stream;
SpotifyExtractor.prototype.stream = async function (track) {
    console.log(`🎧 [SpotifyExtractor.stream] Solicitando stream para: "${track.title}" (URL: ${track.url})`);
    try {
        const result = await origSpotifyStream.call(this, track);
        console.log(`✅ [SpotifyExtractor.stream] Stream obtenido con éxito para: "${track.title}"`);
        return result;
    } catch (err) {
        console.error(`❌ [SpotifyExtractor.stream ERROR] Falló para "${track.title}":`, err.stack || err.message);
        throw err;
    }
};

// Instrumentación con logs detallados para YoutubeExtractor (puente a YouTube)
const origYoutubeBridge = YoutubeExtractor.prototype.bridge;
YoutubeExtractor.prototype.bridge = async function (track) {
    const bridgeQuery = this.createBridgeQuery ? this.createBridgeQuery(track) : `${track.title} ${track.author}`;
    console.log(`🌉 [YoutubeExtractor.bridge] Puenteando pista: "${track.title}" con query: "${bridgeQuery}"`);
    try {
        const stream = await origYoutubeBridge.call(this, track);
        if (!stream) {
            console.warn(`⚠️ [YoutubeExtractor.bridge] Stream devuelto es nulo para: "${bridgeQuery}"`);
        } else {
            console.log(`✅ [YoutubeExtractor.bridge] Stream extraído exitosamente para: "${bridgeQuery}"`);
        }
        return stream;
    } catch (err) {
        console.error(`❌ [YoutubeExtractor.bridge ERROR] Error al puentear "${bridgeQuery}":`, err.stack || err.message);
        throw err;
    }
};

// Parche para YoutubeExtractor: evita que secuestre URLs de Spotify, Apple Music o SoundCloud
// y soluciona el soporte para YouTube Mixes (playlists dinámicas 'RD...') que no tienen 'v=' o usan PlaylistPanelVideo.
const origYoutubeValidate = YoutubeExtractor.prototype.validate;
YoutubeExtractor.prototype.validate = async function (query, type) {
    if (typeof query !== 'string') return false;
    if (/https?:\/\/(?:open|play)\.spotify\.com\//i.test(query)) return false;
    if (/https?:\/\/(?:music\.)?apple\.com\//i.test(query)) return false;
    if (/https?:\/\/soundcloud\.com\//i.test(query)) return false;
    return origYoutubeValidate.call(this, query, type);
};

const origYoutubeHandle = YoutubeExtractor.prototype.handle;
YoutubeExtractor.prototype.handle = async function (query, context) {
    let urlObj;
    try {
        if (query.startsWith('http://') || query.startsWith('https://')) {
            urlObj = new URL(query);
        }
    } catch {}

    const listId = urlObj?.searchParams.get('list');
    if (listId && listId.startsWith('RD')) {
        const videoId = urlObj.searchParams.get('v');

        try {
            const tube = await getInnertube(this.options);
            const nextPayload = { playlistId: listId };
            if (videoId) nextPayload.videoId = videoId;

            const next = await tube.actions.execute('/next', nextPayload);
            const playlistData = next.data?.contents?.twoColumnWatchNextResults?.playlist?.playlist;

            if (playlistData && Array.isArray(playlistData.contents)) {
                const plTitle = playlistData.title || 'YouTube Mix';
                const pl = new Playlist(this.context.player, {
                    title: plTitle,
                    thumbnail: playlistData.contents[0]?.playlistPanelVideoRenderer?.thumbnail?.thumbnails?.[0]?.url,
                    description: '',
                    author: { name: 'YouTube Mix', url: '' },
                    tracks: [],
                    id: listId,
                    url: query,
                    type: 'playlist',
                    source: 'youtube'
                });

                const tracks = [];
                for (const item of playlistData.contents) {
                    const vid = item.playlistPanelVideoRenderer;
                    if (!vid || !vid.videoId) continue;

                    const title = vid.title?.simpleText || vid.title?.runs?.[0]?.text || 'Canción de YouTube';
                    const author = vid.longBylineText?.runs?.[0]?.text || vid.shortBylineText?.runs?.[0]?.text || 'YouTube';
                    const duration = vid.lengthText?.simpleText || '0:00';
                    const thumb = vid.thumbnail?.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${vid.videoId}/hqdefault.jpg`;

                    const track = new Track(this.context.player, {
                        title,
                        description: title,
                        author,
                        url: `https://www.youtube.com/watch?v=${vid.videoId}`,
                        thumbnail: thumb,
                        duration,
                        views: 0,
                        requestedBy: context.requestedBy,
                        playlist: pl,
                        source: 'youtube',
                        queryType: QueryType.YOUTUBE_VIDEO,
                        async requestMetadata() {
                            return vid;
                        }
                    });
                    track.extractor = this;
                    tracks.push(track);
                }

                if (tracks.length > 0) {
                    pl.tracks = tracks;
                    return this.createResponse(pl, tracks);
                }
            }
        } catch (mixErr) {
            console.error('⚠️ [YouTube Mix Parser Error]:', mixErr.message);
        }
    }

    return origYoutubeHandle.call(this, query, context);
};

// ==========================================
// 2. Cliente de Discord y Reproductor
// ==========================================
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

// Buffer de streaming optimizado para el plan gratuito de Render (512MB RAM)
// Evita el consumo excesivo de memoria RAM (highWaterMark seguro de 1MB)
const player = new Player(client, {
    ytdlOptions: {
        quality: 'highestaudio',
        highWaterMark: 1 << 20, // 1MB en lugar de 32MB
        requestOptions: {
            headers: {
                cookie: process.env.YOUTUBE_COOKIE || ""
            }
        }
    }
});

// Hook global para puenteo confiable de audio a YouTube
// Intercepta canciones que provienen de Spotify, Apple Music o fuentes no nativas
// para buscar y extraer su audio de YouTube con logs claros paso a paso.
onBeforeCreateStream(async (track, queryType, queue) => {
    console.log(`🎵 [onBeforeCreateStream] Procesando: "${track.title}" (Fuente: ${track.source || 'desconocida'}, QueryType: ${queryType})`);
    
    const isExternalSource = track.source === 'spotify' || 
                             track.source === 'apple_music' || 
                             track.url?.includes('spotify.com') || 
                             track.url?.includes('apple.com');

    if (isExternalSource) {
        const searchQuery = `${track.title} ${track.author || ''}`.trim();
        console.log(`🌉 [Audio Bridge] Buscando alternativa en YouTube para: "${searchQuery}"`);

        try {
            const ytExt = player.extractors.store.get('com.retrouser955.discord-player.discord-player-youtubei');
            if (!ytExt) {
                console.error('❌ [Audio Bridge ERROR] Motor de YouTube no disponible en extractores.');
                return null;
            }

            const searchRes = await player.search(searchQuery, { searchEngine: QueryType.YOUTUBE_SEARCH });
            if (!searchRes || searchRes.tracks.length === 0) {
                console.warn(`⚠️ [Audio Bridge] YouTube no devolvió resultados para: "${searchQuery}"`);
                return null;
            }

            const ytTrack = searchRes.tracks[0];
            console.log(`🎯 [Audio Bridge] Encontrado en YouTube: "${ytTrack.title}" (${ytTrack.url})`);

            const stream = await ytExt.stream(ytTrack);
            if (stream) {
                console.log(`✅ [Audio Bridge] ¡Stream extraído con éxito para "${track.title}"!`);
                return stream;
            }

            console.warn(`⚠️ [Audio Bridge] ytExt.stream devolvió un stream nulo para "${ytTrack.title}"`);
        } catch (bridgeErr) {
            console.error(`❌ [Audio Bridge ERROR] Falló al puentear "${searchQuery}":`, bridgeErr.stack || bridgeErr.message);
        }
    }
    return null;
});

// Almacenamiento en memoria de las canciones pendientes de playlists por servidor
// Estructura: Map<guildId, { title: string, tracks: Track[], totalCount: number, channel: GuildTextChannel }>
const guildPlaylists = new Map();

// Función auxiliar para alimentar las siguientes canciones de la playlist a la cola
function feedNextPlaylistTrack(queue, targetSize = 2) {
    const pending = guildPlaylists.get(queue.guild.id);
    if (!pending || !pending.tracks || pending.tracks.length === 0) return false;

    let addedAny = false;
    // Mantenemos una reserva de 2 canciones listas en la cola
    // Así, si el usuario hace !skip o una pista termina, siempre hay otra lista de inmediato
    while (queue.tracks.size < targetSize && pending.tracks.length > 0) {
        const nextTrack = pending.tracks.shift();
        if (nextTrack) {
            queue.addTrack(nextTrack);
            console.log(`[Playlist ${queue.guild.id}] Preparada: "${nextTrack.title}". Pendientes en lista: ${pending.tracks.length}`);
            addedAny = true;
        }
    }
    return addedAny;
}

// ==========================================
// 3. Eventos del Reproductor
// ==========================================
player.events.on('playerStart', (queue, track) => {
    if (!track || !track.title) return;
    console.log(`▶️ [${queue.guild.name}] Reproduciendo: ${track.title}`);

    // Cuando la pista empieza a reproducirse, procesamos la siguiente de la playlist
    feedNextPlaylistTrack(queue);
});

// Listeners de depuración profunda (capturan errores internos de YouTube y extractores en Render)
player.on('debug', (message) => {
    const msgStr = typeof message === 'string' ? message : (message?.stack || message?.message || String(message));
    if (msgStr.includes('YouTube') || msgStr.includes('Extractor') || msgStr.includes('stream') || msgStr.includes('Stream') || msgStr.includes('Failed') || msgStr.includes('Error') || msgStr.includes('Bridge')) {
        console.log(`🛠️ [Player Debug] ${msgStr}`);
    }
});

player.events.on('debug', (queue, message) => {
    const msgStr = typeof message === 'string' ? message : (message?.stack || message?.message || String(message));
    if (msgStr.includes('stream') || msgStr.includes('Stream') || msgStr.includes('Failed') || msgStr.includes('extract') || msgStr.includes('fallback') || msgStr.includes('Bridge')) {
        console.log(`🛠️ [Queue Debug ${queue.guild.id}] ${msgStr}`);
    }
});

player.events.on('playerError', (queue, error, track) => {
    console.error(`❌ [Error de audio en ${queue.guild.id}] ${track?.title || 'Pista'}:`, error.stack || error.message || error);
    const channel = queue.metadata?.channel;
    if (channel) {
        channel.send(`⚠️ No se pudo reproducir **${formatTitle(track?.title || 'la pista')}**: ${error.message}`).catch(() => {});
    }

    // Si aún quedan pistas en la playlist pendiente, aseguramos que se preparen
    feedNextPlaylistTrack(queue);
});

player.events.on('playerSkip', (queue, track, reason, description) => {
    console.warn(`⏭️ [Salto en ${queue.guild.name}] ${track?.title || 'Pista'} saltada. Razón: ${reason} - ${description}`);
});

player.events.on('playerFinish', (queue, track) => {
    console.log(`⏹️ [${queue.guild.name}] Terminó de reproducir: ${track?.title || 'Pista'}`);
});

player.events.on('error', (queue, error) => {
    console.error(`❌ [Error de cola en ${queue.guild.id}]:`, error.stack || error.message || error);
});

player.events.on('emptyQueue', (queue) => {
    // Si la cola termina pero quedan pistas en la playlist, alimentamos la siguiente
    const fed = feedNextPlaylistTrack(queue, 2);
    if (fed) {
        setImmediate(() => {
            if (!queue.isPlaying() && queue.tracks.size > 0) {
                queue.node.play(null, { queue: false }).catch(console.error);
            }
        });
        return;
    }

    guildPlaylists.delete(queue.guild.id);
    console.log(`⏹️ Cola vacía en servidor: ${queue.guild.id}`);
});

player.events.on('disconnect', (queue) => {
    guildPlaylists.delete(queue.guild.id);
    console.log(`🔌 Desconectado de canal de voz en servidor: ${queue.guild.id}`);
});

player.events.on('emptyChannel', (queue) => {
    guildPlaylists.delete(queue.guild.id);
    console.log(`👋 [${queue.guild.name}] Canal de voz vacío. Desconectado tras 10 segundos de inactividad.`);
    const channel = queue.metadata?.channel;
    if (channel) {
        channel.send('👋 Me he desconectado porque todos salieron del canal de voz.').catch(() => {});
    }
});

// ==========================================
// 4. Carga de Motores y Encendido del Bot
// ==========================================
client.once('clientReady', async () => {
    console.log('🔄 Registrando motores de audio...');

    try {
        // 1. Cargamos el extractor de YouTubei PRIMERO como motor principal de streaming y puente de audio
        const ytOptions = {
            downloads: {
                trialOrder: ['adaptive', 'sabr']
            }
        };
        if (process.env.YOUTUBE_COOKIE) {
            ytOptions.cookie = process.env.YOUTUBE_COOKIE;
        }
        await player.extractors.register(YoutubeExtractor, ytOptions);

        // 2. Cargamos Spotify y AppleMusic (que se puentean directamente a través de YouTube sin depender de SoundCloud)
        await player.extractors.loadMulti([SpotifyExtractor, AppleMusicExtractor]);

        console.log(`✅ ¡Bot conectado como ${client.user.tag}!`);
        console.log('📦 Motores activos:', player.extractors.store.map(e => e.identifier).join(', '));
        console.log('⚡ Bot optimizado para Render Free Tier (Plan Gratuito)');
        console.log('🎵 Comandos disponibles: !play, !skip, !queue, !autoplay, !stop');
    } catch (error) {
        console.error("❌ Error al cargar motores de audio:", error);
    }
});

// ==========================================
// 5. Utilidades y Limpieza de URLs
// ==========================================
function cleanQuery(query) {
    const trimmed = query.trim();
    try {
        if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
            const parsed = new URL(trimmed);
            // Eliminamos parámetros de rastreo manteniendo intactos IDs y playlists (v, list, t)
            parsed.searchParams.delete('si');
            parsed.searchParams.delete('feature');
            parsed.searchParams.delete('utm_source');
            parsed.searchParams.delete('utm_medium');
            parsed.searchParams.delete('utm_campaign');

            if (parsed.hostname === 'youtube.com') {
                parsed.hostname = 'www.youtube.com';
            }
            return parsed.toString();
        }
    } catch (e) {
        // Si no es una URL válida, se procesa como texto plano
    }
    return trimmed;
}

function formatTitle(title) {
    if (!title) return 'Canción';
    // Remueve asteriscos o caracteres markdown conflictivos para que Discord no rompa el formato en negrita
    return title.replace(/[*_`~]/g, '').trim();
}

// ==========================================
// 6. Manejador de Comandos
// ==========================================
client.on('messageCreate', async (message) => {
    if (message.author.bot || !message.guild) return;
    if (!message.content.startsWith('!')) return;

    const args = message.content.slice(1).trim().split(/ +/);
    const command = args.shift().toLowerCase();

    // ------------------------------------------
    // COMANDO !PLAY
    // ------------------------------------------
    if (command === 'play') {
        const rawQuery = args.join(' ');
        if (!rawQuery) {
            return message.reply('❌ Por favor, escribe el nombre de una canción o proporciona un enlace de YouTube o Spotify.');
        }

        const query = cleanQuery(rawQuery);
        const voiceChannel = message.member.voice.channel;
        if (!voiceChannel) {
            return message.reply('❌ ¡Debes estar conectado a un canal de voz primero!');
        }

        const permissions = voiceChannel.permissionsFor(message.guild.members.me);
        if (!permissions.has(PermissionsBitField.Flags.Connect) || !permissions.has(PermissionsBitField.Flags.Speak)) {
            return message.reply('❌ No tengo permisos suficientes para unirme y hablar en tu canal de voz.');
        }

        const searchMessage = await message.reply(`🔍 Buscando \`${query}\`...`);

        try {
            const searchResult = await player.search(query, {
                requestedBy: message.author
            });

            if (!searchResult || searchResult.isEmpty()) {
                return searchMessage.edit(`❌ No se encontraron resultados para \`${query}\`.`);
            }

            // Crear o recuperar la cola del servidor
            const queue = player.nodes.create(message.guild, {
                metadata: {
                    channel: message.channel,
                    requestedBy: message.author
                },
                selfDeaf: true,
                volume: 80,
                leaveOnEmpty: true,
                leaveOnEmptyCooldown: 10000, // 10 segundos: se apaga/desconecta si todos salen del canal
                leaveOnEnd: false, // NO desconectar por fin de canción para evitar cierres prematuros en Render
                bufferingTimeout: 1500
            });

            try {
                if (!queue.channel || queue.channel.id !== voiceChannel.id || !queue.connection) {
                    await queue.connect(voiceChannel);
                }
                if (queue.connection && queue.connection.state.status !== VoiceConnectionStatus.Ready) {
                    await entersState(queue.connection, VoiceConnectionStatus.Ready, 20000);
                }
            } catch (connErr) {
                console.error('❌ Error conectando a canal de voz:', connErr);
                return searchMessage.edit(`❌ No se pudo conectar al canal de voz: ${connErr.message}`);
            }

            const isPlaylist = searchResult.hasPlaylist() && searchResult.tracks.length > 1;

            if (isPlaylist) {
                const tracks = searchResult.tracks;
                const playlistTitle = searchResult.playlist?.title || 'Lista de reproducción';

                // Si ya había una cola sonando
                const isCurrentlyPlaying = queue.isPlaying();

                if (!isCurrentlyPlaying) {
                    // Modo inicial: Cargar pista actual + 2 de reserva en cola
                    queue.addTrack(tracks[0]);
                    if (tracks[1]) queue.addTrack(tracks[1]);
                    if (tracks[2]) queue.addTrack(tracks[2]);

                    // Las canciones restantes quedan pendientes en memoria
                    const pendingTracks = tracks.slice(3);
                    guildPlaylists.set(message.guild.id, {
                        title: playlistTitle,
                        tracks: pendingTracks,
                        totalCount: tracks.length,
                        channel: message.channel
                    });

                    await queue.node.play(null, { queue: false });

                    return searchMessage.edit(
                        `🎶 Playlist **${formatTitle(playlistTitle)}** añadida (**${tracks.length}** canciones)`
                    );
                } else {
                    // Si ya se está reproduciendo música, sumamos la playlist a la lista de espera pendiente
                    const currentPending = guildPlaylists.get(message.guild.id);
                    if (currentPending) {
                        currentPending.tracks.push(...tracks);
                        currentPending.totalCount += tracks.length;
                    } else {
                        guildPlaylists.set(message.guild.id, {
                            title: playlistTitle,
                            tracks: [...tracks],
                            totalCount: tracks.length,
                            channel: message.channel
                        });
                    }

                    // Si por algún motivo la cola tenía 0 canciones en espera, alimentamos una
                    feedNextPlaylistTrack(queue);

                    return searchMessage.edit(
                        `🎶 Playlist **${formatTitle(playlistTitle)}** añadida (**${tracks.length}** canciones)`
                    );
                }
            } else {
                // Canción individual
                const track = searchResult.tracks[0];
                const wasPlaying = queue.isPlaying();

                queue.addTrack(track);

                if (!wasPlaying) {
                    await queue.node.play(null, { queue: false });
                    return searchMessage.edit(`🎶 Reproduciendo ahora: **${formatTitle(track.title)}**`);
                } else {
                    return searchMessage.edit(`🎶 **${formatTitle(track.title)}** añadida a la cola.`);
                }
            }
        } catch (error) {
            console.error('❌ Error en comando !play:', error);
            return searchMessage.edit(`❌ Ocurrió un error al procesar la solicitud: ${error.message}`);
        }
    }

    // ------------------------------------------
    // COMANDO !SKIP
    // ------------------------------------------
    if (command === 'skip') {
        const queue = player.nodes.get(message.guild);
        if (!queue || (!queue.isPlaying() && !queue.currentTrack)) {
            return message.reply('❌ No hay ninguna canción reproduciéndose ahora mismo.');
        }

        const currentTitle = queue.currentTrack?.title || 'Canción actual';
        // Aseguramos que haya pistas en la cola antes de saltar
        feedNextPlaylistTrack(queue, 2);

        queue.node.skip();
        return message.reply(`⏭️ Se saltó: **${formatTitle(currentTitle)}**.`);
    }

    // ------------------------------------------
    // COMANDO !QUEUE
    // ------------------------------------------
    if (command === 'queue') {
        const queue = player.nodes.get(message.guild);
        if (!queue || !queue.isPlaying()) {
            return message.reply('❌ No hay ninguna canción en la cola actualmente.');
        }

        const current = queue.currentTrack;
        const upcoming = queue.tracks.toArray();
        const pending = guildPlaylists.get(message.guild.id);

        let response = `🎵 **Reproduciendo ahora:**\n▶️ **${formatTitle(current?.title)}** (${current?.duration})\n\n`;

        if (upcoming.length > 0) {
            response += `📋 **Siguiente en cola lista:**\n`;
            upcoming.forEach((t, i) => {
                response += `${i + 1}. **${formatTitle(t.title)}** (${t.duration})\n`;
            });
        }

        if (pending && pending.tracks.length > 0) {
            response += `\n📦 **Playlist en espera (Render mode):** ${pending.tracks.length} canciones pendientes por procesar consecutivamente de **${formatTitle(pending.title)}**.`;
        }

        return message.reply(response);
    }

    // ------------------------------------------
    // COMANDO !AUTOPLAY
    // ------------------------------------------
    if (command === 'autoplay') {
        const queue = player.nodes.get(message.guild);
        if (!queue) {
            return message.reply('❌ Primero debes poner a reproducir al menos una canción (!play).');
        }

        const isAutoplay = queue.repeatMode === QueueRepeatMode.AUTOPLAY;

        if (isAutoplay) {
            queue.setRepeatMode(QueueRepeatMode.OFF);
            return message.reply('🛑 Reproducción automática desactivada.');
        } else {
            queue.setRepeatMode(QueueRepeatMode.AUTOPLAY);
            return message.reply('♾️ Reproducción automática activada. Se agregarán canciones recomendadas al terminar la lista.');
        }
    }

    // ------------------------------------------
    // COMANDO !STOP
    // ------------------------------------------
    if (command === 'stop') {
        const queue = player.nodes.get(message.guild);
        // Limpiamos la playlist pendiente de la memoria
        guildPlaylists.delete(message.guild.id);

        if (!queue || !queue.isPlaying()) {
            return message.reply('❌ No hay ninguna canción reproduciéndose ahora mismo.');
        }

        queue.delete();
        return message.reply('⏹️ Reproducción detenida y cola limpiada. Me he desconectado.');
    }

    // ------------------------------------------
    // COMANDO !HELP
    // ------------------------------------------
    if (command === 'help') {
        return message.reply(
            `📖 **Comandos disponibles:**\n` +
            `• \`!play <nombre o enlace>\`: Reproduce una canción o playlist (YouTube o Spotify).\n` +
            `• \`!skip\`: Salta a la siguiente canción.\n` +
            `• \`!queue\`: Muestra la canción actual y las próximas en espera.\n` +
            `• \`!autoplay\`: Activa o desactiva la reproducción automática continua.\n` +
            `• \`!stop\`: Detiene la música, vacía la cola y desconecta el bot.`
        );
    }
});

// ==========================================
// 7. Iniciar Sesión en Discord
// ==========================================
if (!process.env.DISCORD_TOKEN) {
    console.error('❌ ERROR CRÍTICO: No se encontró la variable DISCORD_TOKEN en las variables de entorno o archivo .env');
} else {
    client.login(process.env.DISCORD_TOKEN);
}