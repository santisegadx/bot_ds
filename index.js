const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
    dns.setDefaultResultOrder('ipv4first');
}
if (require.main === module) {
    require('dotenv').config();
}
const express = require('express');
const { Readable } = require('stream');
const { Client, GatewayIntentBits, PermissionsBitField } = require('discord.js');
const { Player, QueryType, QueueRepeatMode, Track, Playlist, Util, onBeforeCreateStream } = require('discord-player');
const { entersState, VoiceConnectionStatus } = require('discord-voip');
const { YoutubeExtractor, getInnertube } = require('discord-player-youtubei');
const { createAdaptiveStreamMultiStep } = require('simple-ytdl-core');
const { SpotifyExtractor, AppleMusicExtractor } = require('@discord-player/extractor');

// ==========================================
// 0. Servidor Web para Render (Keep-Alive)
// ==========================================
const app = express();
const PORT = process.env.PORT || 3000;
let lastLoginError = null;
let lastDebug = null;
let lastRateLimit = null;

app.get('/', (req, res) => {
    res.send('🎵 Bot de música activo y funcionando 24/7 en Render');
});

app.get('/status', (req, res) => {
    res.json({
        online: client.isReady(),
        tag: client.user ? client.user.tag : null,
        wsStatus: client.ws?.status ?? null,
        hasToken: Boolean(process.env.DISCORD_TOKEN),
        lastLoginError,
        lastDebug,
        lastRateLimit,
        uptime: Math.floor(process.uptime())
    });
});

function startServer() {
    return app.listen(PORT, '0.0.0.0', () => {
        console.log(`🌐 Servidor HTTP escuchando en 0.0.0.0:${PORT}`);
    });
}

function registerProcessErrorHandlers() {
    // Prevención de caídas globales en Render por promesas no capturadas o errores de red
    process.on('unhandledRejection', (reason) => {
        console.error('⚠️ [Unhandled Rejection]:', reason);
    });
    process.on('uncaughtException', (error) => {
        console.error('❌ [Uncaught Exception]:', error);
    });
}

if (require.main === module) {
    startServer();
    registerProcessErrorHandlers();
}

// ==========================================
// 1. Corrección y calibración de Extractores
// ==========================================
function safeGetHostname(query) {
    if (typeof query !== 'string') return '';
    try {
        const parsed = new URL(query.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        return (parsed.hostname || '').toLowerCase();
    } catch {
        return '';
    }
}

// Parche para SpotifyExtractor: asegura el reconocimiento de URLs de Spotify y
// no intercepta búsquedas generales por texto cuando no hay credenciales API.
const origSpotifyValidate = SpotifyExtractor.prototype.validate;
SpotifyExtractor.prototype.validate = async function (query, type) {
    if (typeof query !== 'string') return false;
    const host = safeGetHostname(query);
    if (host === 'open.spotify.com' || host === 'play.spotify.com') {
        try {
            const parsed = new URL(query.trim());
            if (/^\/(?:intl-[a-zA-Z]+\/)?(?:tracks?|playlist|album|artist)\/[a-zA-Z0-9]+/i.test(parsed.pathname)) {
                return true;
            }
        } catch {}
    }
    if (
        host === 'music.apple.com' ||
        host === 'apple.com' ||
        host === 'soundcloud.com' ||
        host === 'm.soundcloud.com' ||
        host === 'on.soundcloud.com'
    ) {
        return false;
    }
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

// Fallback de Autoplay para SpotifyExtractor: delega a YoutubeExtractor si no hay recomendaciones nativas (Bug #2)
const origSpotifyGetRelated = SpotifyExtractor.prototype.getRelatedTracks;
SpotifyExtractor.prototype.getRelatedTracks = async function (track, history) {
    try {
        const res = await origSpotifyGetRelated.call(this, track, history);
        if (res?.tracks?.length > 0) return res;
    } catch (err) {
        console.warn('⚠️ [SpotifyExtractor.getRelatedTracks Fallback]:', err?.message || err);
    }
    const ytExt = this.context?.player?.extractors?.store?.get(YoutubeExtractor.identifier)
        || player?.extractors?.store?.get(YoutubeExtractor.identifier);
    if (ytExt && typeof ytExt.getRelatedTracks === 'function') {
        return ytExt.getRelatedTracks(track, history);
    }
    return typeof this.createResponse === 'function' ? this.createResponse() : { playlist: null, tracks: [] };
};

// Parche para AppleMusicExtractor: restringe a URLs/tipos de Apple Music y evita que intercepte AUTO/AUTO_SEARCH (Bug #4)
const origAppleValidate = AppleMusicExtractor.prototype.validate;
AppleMusicExtractor.prototype.validate = async function (query, type) {
    if (typeof query !== 'string') return false;
    const host = safeGetHostname(query);
    if (host === 'music.apple.com' || host === 'apple.com') {
        try {
            const parsed = new URL(query.trim());
            if (parsed.pathname && parsed.pathname.length > 1) {
                return true;
            }
        } catch {}
    }
    if (
        type === QueryType.APPLE_MUSIC_SONG ||
        type === QueryType.APPLE_MUSIC_ALBUM ||
        type === QueryType.APPLE_MUSIC_PLAYLIST ||
        type === QueryType.APPLE_MUSIC_SEARCH
    ) {
        return true;
    }
    if (type === QueryType.AUTO || type === QueryType.AUTO_SEARCH) {
        return false;
    }
    return origAppleValidate.call(this, query, type);
};

// Fallback de Autoplay para AppleMusicExtractor: delega a YoutubeExtractor si no hay recomendaciones nativas (Bug #2)
const origAppleGetRelated = AppleMusicExtractor.prototype.getRelatedTracks;
AppleMusicExtractor.prototype.getRelatedTracks = async function (track, history) {
    try {
        const res = await origAppleGetRelated.call(this, track, history);
        if (res?.tracks?.length > 0) return res;
    } catch (err) {
        console.warn('⚠️ [AppleMusicExtractor.getRelatedTracks Fallback]:', err?.message || err);
    }
    const ytExt = this.context?.player?.extractors?.store?.get(YoutubeExtractor.identifier)
        || player?.extractors?.store?.get(YoutubeExtractor.identifier);
    if (ytExt && typeof ytExt.getRelatedTracks === 'function') {
        return ytExt.getRelatedTracks(track, history);
    }
    return typeof this.createResponse === 'function' ? this.createResponse() : { playlist: null, tracks: [] };
};

// Instrumentación con resolución explícita para YoutubeExtractor (puente a YouTube asignando bridgedTrack) (Bug #2)
YoutubeExtractor.prototype.bridge = async function (track) {
    const bridgeQuery = typeof this.createBridgeQuery === 'function'
        ? this.createBridgeQuery(track)
        : `${track.title} ${track.author || ''}`.trim();
    console.log(`🌉 [YoutubeExtractor.bridge] Puenteando pista: "${track.title}" con query: "${bridgeQuery}"`);
    try {
        const res = await this.handle(bridgeQuery, {
            type: QueryType.YOUTUBE_SEARCH,
            requestedBy: track.requestedBy
        });
        const ytTrack = res?.tracks?.[0];
        if (!ytTrack) {
            console.warn(`⚠️ [YoutubeExtractor.bridge] No se encontró resultado en YouTube para: "${bridgeQuery}"`);
            return null;
        }
        track.bridgedTrack = ytTrack;
        track.bridgedExtractor = this;
        const stream = await this.stream(ytTrack);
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

// Helper seguro para extraer ID de YouTube sin lanzar excepción en URLs de Spotify/Apple (Bug #3)
function safeExtractYoutubeId(url) {
    if (!url || typeof url !== 'string') return null;
    try {
        const parsed = new URL(url);
        const host = (parsed.hostname || '').toLowerCase();
        if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
            return parsed.pathname.slice(1).split('/')[0] || null;
        }
        if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
            if (parsed.pathname.startsWith('/shorts/')) {
                return parsed.pathname.split('/shorts/')[1]?.split('/')[0] || null;
            }
            return parsed.searchParams.get('v');
        }
    } catch {}
    return null;
}

// Parche para YoutubeExtractor.prototype.getRelatedTracks (Bugs #2 y #3)
YoutubeExtractor.prototype.getRelatedTracks = async function (track, history) {
    try {
        let videoId = safeExtractYoutubeId(track?.bridgedTrack?.url || track?.url);

        if (!videoId) {
            const query = `${track?.title || ''} ${track?.author || ''}`.trim();
            if (query) {
                const searchRes = await this.handle(query, {
                    type: QueryType.YOUTUBE_SEARCH,
                    requestedBy: track?.requestedBy
                });
                const firstMatch = searchRes?.tracks?.[0];
                if (firstMatch) {
                    track.bridgedTrack = firstMatch;
                    videoId = safeExtractYoutubeId(firstMatch.url);
                }
            }
        }

        if (!videoId) return this.createResponse();

        const tube = this.innertube || await getInnertube(this.options || {});
        const info = await tube.getInfo(videoId);
        const next = info?.watch_next_feed;
        if (!next) return this.createResponse();

        const historyTracks = Array.isArray(history?.tracks)
            ? history.tracks
            : (history?.tracks?.toArray ? history.tracks.toArray() : []);

        const historyIds = new Set(
            historyTracks
                .map(h => safeExtractYoutubeId(h?.bridgedTrack?.url || h?.url))
                .filter(Boolean)
        );

        const recommended = next.filter(
            v => v?.type === 'CompactVideo' && v.video_id && !historyIds.has(v.video_id)
        );

        if (!recommended.length) return this.createResponse();

        const tracks = recommended.map(v => {
            const title = v.title?.toString() || 'UNKNOWN TITLE';
            const author = v.author?.name || 'UNKNOWN AUTHOR';
            const duration = Util.buildTimeCode(Util.parseMS((v.duration?.seconds ?? 0) * 1000));
            const thumb = v.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${v.video_id}/hqdefault.jpg`;

            const t = new Track(this.context?.player, {
                title,
                description: title,
                author,
                url: `https://www.youtube.com/watch?v=${v.video_id}`,
                thumbnail: thumb,
                duration,
                views: 0,
                requestedBy: track?.requestedBy,
                source: 'youtube',
                queryType: QueryType.YOUTUBE_VIDEO,
                live: !!v.is_live
            });
            t.extractor = this;
            return t;
        });

        return this.createResponse(null, tracks);
    } catch (err) {
        console.error('⚠️ [Autoplay getRelatedTracks Error]:', err.message);
        return this.createResponse();
    }
};

// Parche para YoutubeExtractor: evita que secuestre URLs de Spotify, Apple Music o SoundCloud
// y soluciona el soporte para YouTube Mixes (playlists dinámicas 'RD...') que no tienen 'v=' o usan PlaylistPanelVideo.
const origYoutubeValidate = YoutubeExtractor.prototype.validate;
YoutubeExtractor.prototype.validate = async function (query, type) {
    if (typeof query !== 'string') return false;
    const host = safeGetHostname(query);
    if (
        host === 'open.spotify.com' ||
        host === 'play.spotify.com' ||
        host === 'music.apple.com' ||
        host === 'apple.com' ||
        host === 'soundcloud.com' ||
        host === 'm.soundcloud.com' ||
        host === 'on.soundcloud.com'
    ) {
        return false;
    }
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
            const tube = this.innertube || await getInnertube(this.options || {});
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

// Listeners de diagnóstico para conexión y errores de Discord Gateway
client.on('error', (err) => {
    console.error('❌ [Discord Client Error]:', err.stack || err.message || err);
});
client.on('warn', (info) => {
    console.warn('⚠️ [Discord Client Warn]:', info);
});
client.on('shardError', (err, shardId) => {
    console.error(`❌ [Discord Shard ${shardId} Error]:`, err.stack || err.message || err);
});
client.on('shardDisconnect', (event, shardId) => {
    console.warn(`⚠️ [Discord Shard ${shardId} Desconectado (Código: ${event?.code})]:`, event?.reason || 'Sin razón');
});
client.on('shardReconnecting', (shardId) => {
    console.log(`🔄 [Discord Shard ${shardId} Reconectando]...`);
});
client.on('shardResume', (shardId, replayedEvents) => {
    console.log(`✅ [Discord Shard ${shardId} Reanudado] (${replayedEvents} eventos)`);
});
client.on('invalidated', () => {
    console.error('❌ [Discord Session Invalidated]: La sesión del bot fue invalidada por Discord.');
});
client.on('debug', (info) => {
    const msg = typeof info === 'string' ? info : String(info);
    if (!msg.includes('Heartbeat')) {
        lastDebug = msg;
        console.log('🐛 [Discord Debug]:', msg);
    }
});
client.rest.on('rateLimited', (rateLimitInfo) => {
    lastRateLimit = rateLimitInfo;
    console.warn('⏳ [Discord REST RateLimited]:', JSON.stringify(rateLimitInfo));
});

// Buffer de streaming optimizado para el plan gratuito de Render (512MB RAM)
// Evita el consumo excesivo de memoria RAM (highWaterMark seguro de 1MB)
const player = new Player(client, {
    queryCache: null, // Evita bug de expiración invertida en discord-player 7.2.0 y ahorra RAM en Render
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

function parseCookieString(cookieStr) {
    if (!cookieStr || typeof cookieStr !== 'string') return [];
    return cookieStr
        .split(';')
        .map((part) => {
            const idx = part.indexOf('=');
            if (idx <= 0) return null;
            const name = part.slice(0, idx).trim();
            const value = part.slice(idx + 1).trim();
            return name ? { name, value } : null;
        })
        .filter(Boolean);
}

// Extractor multi-motor para YouTube con diagnóstico detallado por método:
// 1. Innertube download (VISIONOS)
// 2. @distube/ytdl-core con YOUTUBE_COOKIE (si está disponible)
// 3. simple-ytdl-core (adaptive multi-step)
// 4. Innertube download por defecto
async function customCreateStream(track, ext) {
    const videoId = safeExtractYoutubeId(track?.url);
    if (!videoId) {
        throw new Error(`No se pudo extraer el ID de YouTube para la URL: ${track?.url}`);
    }
    const tube = ext?.innertube || await getInnertube(ext?.options || {});

    // Intento 1: Innertube download directo (VISIONOS)
    try {
        const webStream = await tube.download(videoId, {
            type: 'audio',
            quality: 'best',
            client: 'VISIONOS'
        });
        if (webStream) {
            console.log(`✅ [customCreateStream] Stream obtenido vía Innertube VISIONOS para ${videoId}`);
            return Readable.fromWeb(webStream);
        }
    } catch (vErr) {
        console.warn(`⚠️ [customCreateStream VISIONOS falló para ${videoId}]:`, vErr?.message || vErr);
    }

    // Intento 2: @distube/ytdl-core (soporta cookies nativas vía createAgent)
    try {
        const ytdl = require('@distube/ytdl-core');
        const cookies = parseCookieString(process.env.YOUTUBE_COOKIE);
        const agent = cookies.length > 0 ? ytdl.createAgent(cookies) : undefined;
        const info = await ytdl.getInfo(track.url, agent ? { agent } : {});
        const stream = ytdl.downloadFromInfo(info, {
            filter: 'audioonly',
            quality: 'highestaudio',
            highWaterMark: 1 << 20
        });
        if (stream) {
            console.log(`✅ [customCreateStream] Stream obtenido vía @distube/ytdl-core para ${videoId}`);
            return stream;
        }
    } catch (yErr) {
        console.warn(`⚠️ [customCreateStream @distube/ytdl-core falló para ${videoId}]:`, yErr?.message || yErr);
    }

    // Intento 3: simple-ytdl-core multi-step
    try {
        const adaptiveStream = await createAdaptiveStreamMultiStep(tube, videoId);
        if (adaptiveStream) {
            console.log(`✅ [customCreateStream] Stream obtenido vía simple-ytdl-core para ${videoId}`);
            return adaptiveStream;
        }
    } catch (aErr) {
        console.warn(`⚠️ [customCreateStream simple-ytdl-core falló para ${videoId}]:`, aErr?.message || aErr);
    }

    // Intento 4: Innertube download por defecto
    const defaultWebStream = await tube.download(videoId, {
        type: 'audio',
        quality: 'best'
    });
    console.log(`✅ [customCreateStream] Stream obtenido vía Innertube default para ${videoId}`);
    return Readable.fromWeb(defaultWebStream);
}

// Hook global para puenteo confiable de audio a YouTube
// Intercepta canciones que provienen de Spotify, Apple Music o fuentes no nativas
// para buscar y extraer su audio de YouTube con logs claros paso a paso.
onBeforeCreateStream(async (track, queryType) => {
    console.log(`🎵 [onBeforeCreateStream] Procesando: "${track.title}" (Fuente: ${track.source || 'desconocida'}, QueryType: ${queryType})`);
    
    const trackHost = safeGetHostname(track.url);
    const isExternalSource = track.source === 'spotify' ||
                             track.source === 'apple_music' ||
                             trackHost === 'open.spotify.com' ||
                             trackHost === 'play.spotify.com' ||
                             trackHost === 'music.apple.com' ||
                             trackHost === 'apple.com';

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

            track.bridgedTrack = ytTrack;
            track.bridgedExtractor = ytExt;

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
    if (!queue || queue.deleted || !queue.guild) return false;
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
        channel.send(
            clampDiscordMessage(`⚠️ No se pudo reproducir **${truncateTitle(track?.title || 'la pista')}**: ${formatErrorMessage(error)}`)
        ).catch(() => {});
    }

    // Si aún quedan pistas en la playlist pendiente, aseguramos que se preparen
    feedNextPlaylistTrack(queue);
});

player.events.on('playerSkip', (queue, track, reason, description) => {
    console.warn(`⏭️ [Salto en ${queue.guild.name}] ${track?.title || 'Pista'} saltada. Razón: ${reason} - ${description}`);
    feedNextPlaylistTrack(queue, 2);
});

player.events.on('playerFinish', (queue, track) => {
    console.log(`⏹️ [${queue.guild.name}] Terminó de reproducir: ${track?.title || 'Pista'}`);
    feedNextPlaylistTrack(queue, 2);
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
            createStream: customCreateStream,
            downloads: {
                trialOrder: ['adaptive', 'sabr']
            }
        };
        if (process.env.YOUTUBE_COOKIE) {
            ytOptions.cookie = process.env.YOUTUBE_COOKIE;
        }
        await player.extractors.register(YoutubeExtractor, ytOptions);

        // 2. Cargamos Spotify y AppleMusic (que se puentean directamente a través de YouTube sin depender de SoundCloud)
        const spotifyOptions = {};
        const spotifyClientId = process.env.SPOTIFY_CLIENT_ID || process.env.DP_SPOTIFY_CLIENT_ID;
        const spotifyClientSecret = process.env.SPOTIFY_CLIENT_SECRET || process.env.DP_SPOTIFY_CLIENT_SECRET;
        if (spotifyClientId) spotifyOptions.clientId = spotifyClientId;
        if (spotifyClientSecret) spotifyOptions.clientSecret = spotifyClientSecret;
        await player.extractors.register(SpotifyExtractor, spotifyOptions);
        await player.extractors.register(AppleMusicExtractor, {});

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
    if (typeof query !== 'string') return '';
    const trimmed = query.trim();
    if (!trimmed) return '';
    try {
        const lower = trimmed.toLowerCase();
        if (lower.startsWith('http://') || lower.startsWith('https://')) {
            const parsed = new URL(trimmed);
            // Eliminamos parámetros de rastreo manteniendo intactos IDs y playlists (v, list, t)
            parsed.searchParams.delete('si');
            parsed.searchParams.delete('feature');
            parsed.searchParams.delete('utm_source');
            parsed.searchParams.delete('utm_medium');
            parsed.searchParams.delete('utm_campaign');

            const host = parsed.hostname.toLowerCase();
            const ytHosts = ['youtube.com', 'm.youtube.com', 'music.youtube.com', 'gaming.youtube.com', 'www.youtube.com'];
            if (ytHosts.includes(host)) {
                parsed.protocol = 'https:';
                parsed.hostname = 'www.youtube.com';
                const lowerPath = parsed.pathname.toLowerCase();
                let videoId = null;

                if (lowerPath.startsWith('/shorts/') || lowerPath.startsWith('/live/')) {
                    const prefixLength = lowerPath.startsWith('/shorts/') ? '/shorts/'.length : '/live/'.length;
                    const id = parsed.pathname.slice(prefixLength).split('/')[0];
                    if (id) {
                        parsed.pathname = '/watch';
                        videoId = id;
                    }
                } else if (lowerPath === '/watch' && parsed.searchParams.has('v')) {
                    parsed.pathname = '/watch';
                    videoId = parsed.searchParams.get('v');
                }

                if (videoId) {
                    const extraParams = [];
                    for (const [k, val] of parsed.searchParams.entries()) {
                        if (k !== 'v') extraParams.push([k, val]);
                    }
                    parsed.search = '';
                    parsed.searchParams.append('v', videoId);
                    for (const [k, val] of extraParams) {
                        parsed.searchParams.append(k, val);
                    }
                }
            } else if (host === 'youtu.be' || host === 'open.spotify.com' || host === 'music.apple.com' || host === 'itunes.apple.com') {
                parsed.protocol = 'https:';
            }
            return parsed.toString();
        }
    } catch (e) {
        // Si no es una URL válida, se procesa como texto plano
    }
    return trimmed;
}

function formatTitle(title) {
    if (!title || typeof title !== 'string') return 'Canción';
    // Deshace escapes de Markdown generados por Track (escapeMarkdown) antes de limpiar símbolos conflictivos
    return title.replace(/\\([*_`~\\|])/g, '$1').replace(/[*_`~]/g, '').trim();
}

function truncateTitle(title, max = 200) {
    const formatted = formatTitle(title);
    if (formatted.length <= max) return formatted;
    return `${formatted.slice(0, Math.max(0, max - 3))}...`;
}

function clampDiscordMessage(text, max = 1950) {
    if (typeof text !== 'string') return '';
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 3))}...`;
}

function formatErrorMessage(error) {
    if (!error) return 'Error desconocido';
    const raw = typeof error === 'string' ? error : (error.message || String(error));
    const firstLine = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'Error desconocido';
    return firstLine.length > 200 ? `${firstLine.slice(0, 197)}...` : firstLine;
}

function isVoiceChannelEmptyOfHumans(channel) {
    return channel?.members?.filter ? channel.members.filter(m => !m.user?.bot).size === 0 : false;
}

function isQueueBuffering(queue) {
    if (!queue) return false;
    try {
        return Boolean(queue.node?.isBuffering?.());
    } catch {
        return queue.dispatcher?.audioPlayer?.state?.status === 'buffering';
    }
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
        const displayQuery = query.length > 200 ? `${query.slice(0, 197)}...` : query;
        const voiceChannel = message.member?.voice?.channel;
        if (!voiceChannel) {
            return message.reply('❌ ¡Debes estar conectado a un canal de voz primero!');
        }

        const permissions = voiceChannel.permissionsFor(message.guild.members.me);
        if (!permissions.has(PermissionsBitField.Flags.Connect) || !permissions.has(PermissionsBitField.Flags.Speak)) {
            return message.reply('❌ No tengo permisos suficientes para unirme y hablar en tu canal de voz.');
        }

        const existingQueue = player.nodes.get(message.guild);
        if (
            existingQueue?.channel &&
            existingQueue.channel.id !== voiceChannel.id &&
            !isVoiceChannelEmptyOfHumans(existingQueue.channel)
        ) {
            return message.reply('❌ Ya estoy conectado en otro canal de voz. Únete a ese canal de voz para agregar canciones.');
        }

        const searchMessage = await message.reply(`🔍 Buscando \`${displayQuery}\`...`);
        let queue = null;

        try {
            const searchResult = await player.search(query, {
                requestedBy: message.author
            });

            if (!searchResult || searchResult.isEmpty()) {
                return searchMessage.edit(`❌ No se encontraron resultados para \`${displayQuery}\`.`);
            }

            // Crear o recuperar la cola del servidor
            queue = player.nodes.create(message.guild, {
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

            const entry = queue.tasksQueue.acquire();
            await entry.getTask();

            try {
                if (queue.deleted) {
                    return searchMessage.edit('⏹️ La solicitud fue cancelada.');
                }

                if (
                    queue.channel &&
                    queue.channel.id !== voiceChannel.id &&
                    !isVoiceChannelEmptyOfHumans(queue.channel)
                ) {
                    return searchMessage.edit('❌ Ya estoy conectado en otro canal de voz. Únete a ese canal de voz para agregar canciones.');
                }

                try {
                    if (!queue.channel || queue.channel.id !== voiceChannel.id || !queue.connection) {
                        queue.__pendingVoiceChannelId = voiceChannel.id;
                        try {
                            await queue.connect(voiceChannel);
                        } finally {
                            delete queue.__pendingVoiceChannelId;
                        }
                    }
                    if (queue.connection && queue.connection.state.status !== VoiceConnectionStatus.Ready) {
                        await entersState(queue.connection, VoiceConnectionStatus.Ready, 20000);
                    }
                } catch (connErr) {
                    if (queue.deleted) {
                        try {
                            queue.dispatcher?.disconnect?.();
                        } catch {}
                        return searchMessage.edit('⏹️ La solicitud fue cancelada.');
                    }
                    console.error('❌ Error conectando a canal de voz:', connErr);
                    return searchMessage.edit(
                        clampDiscordMessage(`❌ No se pudo conectar al canal de voz: ${formatErrorMessage(connErr)}`)
                    );
                }

                if (queue.deleted) {
                    try {
                        queue.dispatcher?.disconnect?.();
                    } catch {}
                    return searchMessage.edit('⏹️ La solicitud fue cancelada.');
                }

                const isPlaylist = searchResult.hasPlaylist() && searchResult.tracks.length > 1;
                const isQueueActive = queue.isPlaying() || isQueueBuffering(queue) || Boolean(queue.isTransitioning?.()) || queue.currentTrack != null;

                if (isPlaylist) {
                    const tracks = searchResult.tracks;
                    const playlistTitle = searchResult.playlist?.title || 'Lista de reproducción';

                    if (!isQueueActive) {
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
                        if (queue.deleted) {
                            return searchMessage.edit('⏹️ La solicitud fue cancelada.');
                        }

                        return searchMessage.edit(
                            clampDiscordMessage(
                                `🎶 Playlist **${truncateTitle(playlistTitle)}** añadida (**${tracks.length}** canciones)`
                            )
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
                            clampDiscordMessage(
                                `🎶 Playlist **${truncateTitle(playlistTitle)}** añadida (**${tracks.length}** canciones)`
                            )
                        );
                    }
                } else {
                    // Canción individual
                    const track = searchResult.tracks[0];

                    queue.addTrack(track);

                    if (!isQueueActive) {
                        await queue.node.play(null, { queue: false });
                        if (queue.deleted) {
                            return searchMessage.edit('⏹️ La solicitud fue cancelada.');
                        }
                        return searchMessage.edit(
                            clampDiscordMessage(`🎶 Reproduciendo ahora: **${truncateTitle(track.title)}**`)
                        );
                    } else {
                        return searchMessage.edit(
                            clampDiscordMessage(`🎶 **${truncateTitle(track.title)}** añadida a la cola.`)
                        );
                    }
                }
            } finally {
                queue.tasksQueue.release();
            }
        } catch (error) {
            if (error?.message === 'Cancelled' || queue?.deleted) {
                return searchMessage.edit('⏹️ La solicitud fue cancelada.');
            }
            console.error('❌ Error en comando !play:', error);
            return searchMessage.edit(
                clampDiscordMessage(`❌ Ocurrió un error al procesar la solicitud: ${formatErrorMessage(error)}`)
            );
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

        const userVoice = message.member?.voice?.channel;
        if (!userVoice || (queue.channel && queue.channel.id !== userVoice.id)) {
            return message.reply('❌ Debes estar en el mismo canal de voz que el bot para saltar la canción.');
        }

        const currentTitle = queue.currentTrack?.title || 'Canción actual';
        // Aseguramos que haya pistas en la cola antes de saltar
        feedNextPlaylistTrack(queue, 2);

        queue.node.skip();
        return message.reply(clampDiscordMessage(`⏭️ Se saltó: **${truncateTitle(currentTitle)}**.`));
    }

    // ------------------------------------------
    // COMANDO !QUEUE
    // ------------------------------------------
    if (command === 'queue') {
        const queue = player.nodes.get(message.guild);
        const hasQueueContent = Boolean(
            queue && (
                queue.isPlaying() ||
                isQueueBuffering(queue) ||
                Boolean(queue.isTransitioning?.()) ||
                queue.currentTrack != null ||
                queue.tracks.size > 0
            )
        );
        if (!hasQueueContent) {
            return message.reply('❌ No hay ninguna canción en la cola actualmente.');
        }

        const MAX_QUEUE_LENGTH = 1950;
        const MAX_UPCOMING_DISPLAY = 10;

        const current = queue.currentTrack;
        const upcoming = queue.tracks.toArray();
        const pending = guildPlaylists.get(message.guild.id);

        const currentLine = current
            ? `▶️ **${formatTitle(current.title)}** (${current.duration || '0:00'})`
            : '⏳ **Cargando / en buffer...**';
        let response = `🎵 **Reproduciendo ahora:**\n${currentLine}\n\n`;

        const pendingSection = (pending && pending.tracks.length > 0)
            ? `\n📦 **Playlist en espera (Render mode):** ${pending.tracks.length} canciones pendientes por procesar consecutivamente de **${formatTitle(pending.title)}**.`
            : '';

        if (upcoming.length > 0) {
            const visibleTracks = upcoming.slice(0, MAX_UPCOMING_DISPLAY);
            let upcomingSection = '📋 **Siguiente en cola lista:**\n';
            let shownCount = 0;

            for (let i = 0; i < visibleTracks.length; i += 1) {
                const t = visibleTracks[i];
                const line = `${i + 1}. **${formatTitle(t.title)}** (${t.duration || '0:00'})\n`;
                const remainingAfterThis = upcoming.length - (i + 1);
                const remainderNotice = remainingAfterThis > 0
                    ? `...y ${remainingAfterThis} canción(es) más en la cola inmediata.\n`
                    : '';

                if (response.length + upcomingSection.length + line.length + remainderNotice.length + pendingSection.length <= MAX_QUEUE_LENGTH) {
                    upcomingSection += line;
                    shownCount += 1;
                } else {
                    break;
                }
            }

            if (shownCount === 0 && visibleTracks.length > 0) {
                const t = visibleTracks[0];
                const prefix = '1. **';
                const suffix = `** (${t.duration || '0:00'})\n`;
                const remainingAfterFirst = upcoming.length - 1;
                const remainderNotice = remainingAfterFirst > 0
                    ? `...y ${remainingAfterFirst} canción(es) más en la cola inmediata.\n`
                    : '';
                const available = MAX_QUEUE_LENGTH - response.length - upcomingSection.length - prefix.length - suffix.length - remainderNotice.length - pendingSection.length;
                if (available > 10) {
                    const titleText = formatTitle(t.title);
                    const clippedTitle = titleText.length > available ? `${titleText.slice(0, available - 3)}...` : titleText;
                    upcomingSection += `${prefix}${clippedTitle}${suffix}`;
                    shownCount = 1;
                }
            }

            const hiddenCount = upcoming.length - shownCount;
            if (hiddenCount > 0) {
                upcomingSection += `...y ${hiddenCount} canción(es) más en la cola inmediata.\n`;
            }

            response += upcomingSection;
        }

        if (pendingSection) {
            response += pendingSection;
        }

        if (response.length > MAX_QUEUE_LENGTH) {
            response = `${response.slice(0, MAX_QUEUE_LENGTH - 3)}...`;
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

        const userVoice = message.member?.voice?.channel;
        if (!userVoice || (queue.channel && queue.channel.id !== userVoice.id)) {
            return message.reply('❌ Debes estar en el mismo canal de voz que el bot para cambiar el modo automático.');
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
        const hasActiveOrConnectedQueue = Boolean(
            queue && (
                queue.connection ||
                queue.channel ||
                queue.__pendingVoiceChannelId ||
                queue.isPlaying() ||
                isQueueBuffering(queue) ||
                Boolean(queue.isTransitioning?.()) ||
                queue.currentTrack != null ||
                queue.tracks.size > 0 ||
                (queue.tasksQueue?.size || 0) > 0 ||
                (queue.node?.tasksQueue?.size || 0) > 0
            )
        );

        if (!hasActiveOrConnectedQueue) {
            return message.reply('❌ No hay ninguna canción reproduciéndose ahora mismo.');
        }

        const userVoice = message.member?.voice?.channel;
        const activeChannelId = queue.channel?.id || queue.__pendingVoiceChannelId;
        if (!userVoice || (activeChannelId && activeChannelId !== userVoice.id)) {
            return message.reply('❌ Debes estar en el mismo canal de voz que el bot para detener la música.');
        }

        // Limpiamos la playlist pendiente de la memoria solo después de validar cola y canal de voz
        guildPlaylists.delete(message.guild.id);
        queue.delete();
        return message.reply('⏹️ Música detenida y cola limpiada.');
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
async function probeDiscordGateway(token) {
    try {
        const res = await fetch('https://discord.com/api/v10/gateway/bot', {
            headers: { Authorization: `Bot ${token}` },
            signal: AbortSignal.timeout(5000)
        });
        const retryAfter = res.headers.get('retry-after');
        const cfRay = res.headers.get('cf-ray');
        console.warn(`🔎 [Gateway Probe] HTTP ${res.status} | Retry-After: ${retryAfter || 'N/A'} | CF-Ray: ${cfRay || 'N/A'}`);
        return { status: res.status, retryAfter };
    } catch (err) {
        console.warn(`🔎 [Gateway Probe Error]: ${err?.message || err}`);
        return { status: null, error: err?.message || String(err) };
    }
}

async function startBot(attempt = 1) {
    const rawToken = process.env.DISCORD_TOKEN;
    const token = typeof rawToken === 'string' ? rawToken.trim().replace(/^["']|["']$/g, '') : '';
    if (!token) {
        lastLoginError = 'DISCORD_TOKEN no encontrado o vacío';
        console.error('❌ ERROR CRÍTICO: No se encontró la variable DISCORD_TOKEN en las variables de entorno o archivo .env');
        return null;
    }

    if (client.isReady()) return token;

    console.log(`🔄 Iniciando sesión en Discord (intento #${attempt}, token longitud: ${token.length})...`);
    let loginTimer = null;
    try {
        const loginPromise = client.login(token);
        const timeoutPromise = new Promise((_, reject) => {
            loginTimer = setTimeout(() => reject(new Error('LOGIN_TIMEOUT_25S')), 25000);
            if (typeof loginTimer.unref === 'function') loginTimer.unref();
        });

        const res = await Promise.race([loginPromise, timeoutPromise]);
        clearTimeout(loginTimer);
        lastLoginError = null;
        console.log('📡 Token aceptado por Discord. Esperando evento clientReady...');
        return res;
    } catch (err) {
        if (loginTimer) clearTimeout(loginTimer);
        const errMsg = err?.message || String(err);
        lastLoginError = errMsg;
        console.error(`❌ Error al iniciar sesión en Discord (intento #${attempt}):`, err?.stack || errMsg);

        let retryDelayMs = Math.min(30000, 5000 * attempt);
        if (errMsg === 'LOGIN_TIMEOUT_25S') {
            const probe = await probeDiscordGateway(token);
            if (probe.status === 429 && probe.retryAfter) {
                const retryAfterSec = Number(probe.retryAfter);
                lastLoginError = `Rate limit HTTP 429 de Discord/Cloudflare (Retry-After: ${probe.retryAfter}s)`;
                if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
                    retryDelayMs = Math.min((retryAfterSec + 2) * 1000, 3600000);
                }
            }
            try {
                await client.destroy();
            } catch {}
        }

        console.log(`⏳ Reintentando conexión a Discord en ${Math.round(retryDelayMs / 1000)}s...`);
        const retryTimer = setTimeout(() => {
            startBot(attempt + 1);
        }, retryDelayMs);
        if (typeof retryTimer.unref === 'function') retryTimer.unref();
        return null;
    }
}

if (require.main === module) {
    startBot();
}

module.exports = {
    app,
    client,
    player,
    guildPlaylists,
    feedNextPlaylistTrack,
    cleanQuery,
    formatTitle,
    truncateTitle,
    clampDiscordMessage,
    formatErrorMessage,
    safeExtractYoutubeId,
    safeGetHostname
};