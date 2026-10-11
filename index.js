require('dotenv').config();
const express = require('express');
const { Client, GatewayIntentBits } = require('discord.js');
const { Player } = require('discord-player');

// ==========================================
// 0. Servidor Web para Render (Keep-Alive)
// ==========================================
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
    res.send('🎵 Bot de música activo y funcionando 24/7');
});

app.listen(PORT, () => {
    console.log(`🌐 Servidor HTTP escuchando en el puerto ${PORT}`);
});

// 1. Inicializar el cliente de Discord
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

// 2. Inicializar el reproductor
const player = new Player(client, {
    ytdlOptions: {
        quality: 'highestaudio',
        highWaterMark: 1 << 25,
        requestOptions: {
            headers: {
                cookie: "" // Ayuda a evadir bloqueos básicos
            }
        }
    },
    // Le inyectamos el motor clásico y confiable de Distube como puente
    bridgeProvider: require('@discord-player/extractor').BridgeProvider
});

// 3. Eventos del reproductor
// NOTA: Se ha eliminado el envío del mensaje en 'playerStart' para evitar el spam en el chat.
player.events.on('playerError', (queue, error) => {
    console.log(`❌ [Error de audio] No se pudo reproducir la pista: ${error.message}`);
});

player.events.on('error', (queue, error) => {
    console.log(`❌ [Error de conexión] Problema en el canal de voz: ${error.message}`);
});

player.events.on('debug', (queue, message) => {
    console.log(`[DEBUG][Player] ${message}`);
});

// 4. Evento de encendido (AQUÍ CARGAMOS LOS MOTORES)
client.once('ready', async () => {
    console.log('Cargando motores de audio...');

    try {
        // 1. Cargamos el extractor de YouTube modificado para que LEA las listas correctamente
        const { YoutubeExtractor } = require('discord-player-youtubei');
        await player.extractors.register(YoutubeExtractor, {});
        
        // 2. Cargamos Spotify y otros motores estables
        const { SpotifyExtractor, AppleMusicExtractor, SoundCloudExtractor } = require('@discord-player/extractor');
        await player.extractors.loadMulti([SpotifyExtractor, AppleMusicExtractor, SoundCloudExtractor]);
        
        // 3. Cargamos la variante de Youtubei para asegurar la EXTRACCIÓN de audio
        const youtubei = require("discord-player-youtubei");
        const extractorSeguro = youtubei.YoutubeiExtractor || youtubei.default || youtubei;
        await player.extractors.register(extractorSeguro, {});

        console.log(`✅ ¡Bot conectado como ${client.user.tag}!`);
        console.log('Motores activos:', player.extractors.store.map(e => e.identifier).join(', '));
        console.log('Esperando comandos (!play, !skip, !stop, !autoplay)...');
    } catch (error) {
        console.error("❌ Error al cargar los motores de audio:", error);
    }
});

// 5. Manejador de comandos
client.on('messageCreate', async (message) => {
    console.log(`[DEBUG] Mensaje detectado: ${message.content}`);

    if (message.author.bot || !message.guild) return;
    if (!message.content.startsWith('!')) return;

    const args = message.content.slice(1).trim().split(/ +/);
    const command = args.shift().toLowerCase();

    if (command === 'play') {
        let query = args.join(' ');
        if (!query) return message.reply('❌ Por favor, escribe el nombre de una canción o un enlace.');

        // Limpieza automática de "Share Trackers" y forzado de "www." para enlaces de YouTube
        if (query.includes('youtube.com') || query.includes('youtu.be')) {
            query = query.split('&si=')[0].split('?si=')[0];
            if (query.startsWith('https://youtube.com')) {
                query = query.replace('https://youtube.com', 'https://www.youtube.com');
            }
        }

        const channel = message.member.voice.channel;
        if (!channel) return message.reply('❌ ¡Debes estar conectado a un canal de voz primero!');

        const searchMessage = await message.reply(`🔍 Buscando \`${query}\`...`);

        try {
            const { track, searchResult } = await player.play(channel, query, {
                nodeOptions: { metadata: message }
            });

            if (searchResult.hasPlaylist()) {
                return searchMessage.edit(`🎶 Playlist **${searchResult.playlist.title}** añadida con **${searchResult.tracks.length}** canciones a la cola.`);
            }

            return searchMessage.edit(`🎶 **${track.title}** añadida a la cola.`);
        } catch (e) {
            console.error(e);
            return searchMessage.edit(`❌ Ocurrió un error al intentar reproducir.`);
        }
    }

    if (command === 'skip') {
        const queue = player.nodes.get(message.guild);
        if (!queue || !queue.isPlaying()) return message.reply('❌ No hay ninguna canción reproduciéndose ahora mismo.');

        queue.node.skip();
        return message.reply('⏭️ Canción saltada.');
    }

    if (command === 'autoplay') {
        const queue = player.nodes.get(message.guild);
        if (!queue) return message.reply('❌ Primero debes poner a reproducir al menos una canción (!play).');

        const isAutoplay = queue.repeatMode === 3;

        if (isAutoplay) {
            queue.setRepeatMode(0);
            return message.reply('🛑 Reproducción automática desactivada.');
        } else {
            queue.setRepeatMode(3);
            return message.reply('♾️ Reproducción automática activada. El bot seguirá agregando música relacionada de YouTube.');
        }
    }

    if (command === 'stop') {
        const queue = player.nodes.get(message.guild);
        if (!queue || !queue.isPlaying()) return message.reply('❌ No hay ninguna canción reproduciéndose ahora mismo.');

        queue.delete();
        return message.reply('⏹️ Reproducción detenida y cola limpiada. Me desconecto.');
    }
});

// 6. Iniciar sesión
client.login(process.env.DISCORD_TOKEN);