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

// ==========================================
// 1. Inicializar el cliente de Discord
// ==========================================
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

// 2. Inicializar el reproductor
const player = new Player(client);

// 3. Eventos del reproductor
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
        // 1. Traemos la lista completa y oficial de motores por defecto
        const { DefaultExtractors } = require('@discord-player/extractor');
        
        // 2. Filtramos la lista para cargar todos (Spotify, etc.) excepto el YouTube original roto
        const motoresSeguros = DefaultExtractors.filter(ext => ext && ext.name !== 'YouTubeExtractor');
        
        // 3. Cargamos los motores seguros sin riesgo de errores "undefined"
        await player.extractors.loadMulti(motoresSeguros);
        
        // 4. Cargamos de forma segura nuestro motor anti-bloqueos para YouTube
        const youtubei = require("discord-player-youtubei");
        const extractorSeguro = youtubei.YoutubeiExtractor || youtubei.default || youtubei;
        await player.extractors.register(extractorSeguro, {});
        
        console.log(`✅ ¡Bot conectado como ${client.user.tag}!`);
        console.log('Motores activos:', player.extractors.store.map(e => e.identifier).join(', '));
        console.log('Esperando comandos (!play, !skip, !stop)...');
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

        // Limpieza automática de rastreadores y forzado de "www." para evitar errores N/A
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
            // Ejecutamos la búsqueda y extraemos tanto la primera pista como el resultado completo
            const { track, searchResult } = await player.play(channel, query, {
                nodeOptions: { metadata: message }
            });

            // Si el bot detecta que el enlace es una playlist completa
            if (searchResult.hasPlaylist()) {
                return searchMessage.edit(`🎶 Playlist **${searchResult.playlist.title}** añadida con **${searchResult.tracks.length}** canciones a la cola.`);
            }

            // Si es solo una canción individual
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