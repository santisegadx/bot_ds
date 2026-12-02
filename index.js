const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
    dns.setDefaultResultOrder('ipv4first');
}
if (require.main === module) {
    require('dotenv').config();
}
const express = require('express');
const { Readable, PassThrough } = require('stream');
const { Agent: UndiciAgent, fetch: undiciFetch } = require('undici');
const { Platform } = require('youtubei.js');
const { Ytdl, Quality } = require('@distube/ytdl-core');
const { Client, GatewayIntentBits, PermissionsBitField } = require('discord.js');
const { Player, QueryType, QueueRepeatMode, Track, Playlist, Util, FFmpeg, onBeforeCreateStream } = require('discord-player');
const { entersState, VoiceConnectionStatus } = require('discord-voip');
const { YoutubeExtractor, getInnertube } = require('discord-player-youtubei');
const { createAdaptiveStreamMultiStep, createSabrStream } = require('simple-ytdl-core');
const { SpotifyExtractor, AppleMusicExtractor } = require('@discord-player/extractor');

// ==========================================
// 0.0. HTTP Fetch con límite ampliado de headers (YouTube UND_ERR_HEADERS_OVERFLOW)
// ==========================================
const ytHttpAgent = new UndiciAgent({
    maxHeaderSize: 131072
});

async function ytFetch(input, init) {
    if (input && typeof input === 'object' && !(input instanceof URL) && 'url' in input) {
        const req = input;
        const mergedHeaders = new Headers(req.headers || undefined);
        if (init?.headers) {
            const extra = new Headers(init.headers);
            extra.forEach((value, key) => mergedHeaders.set(key, value));
        }
        const method = init?.method || req.method || 'GET';
        let body = init?.body;
        if (body === undefined && method !== 'GET' && method !== 'HEAD' && req.body != null && !req.bodyUsed) {
            body = typeof req.arrayBuffer === 'function' ? await req.arrayBuffer() : req.body;
        }
        const reqInit = {
            method,
            headers: Object.fromEntries(mergedHeaders.entries()),
            redirect: init?.redirect || req.redirect || 'follow',
            signal: init?.signal || req.signal,
            dispatcher: ytHttpAgent
        };
        if (body !== undefined && body !== null) {
            reqInit.body = body;
        }
        return undiciFetch(req.url, reqInit);
    }

    const url = input instanceof URL ? input.toString() : input;
    const reqInit = { ...(init || {}), dispatcher: ytHttpAgent };
    if (reqInit.headers instanceof Headers) {
        reqInit.headers = Object.fromEntries(reqInit.headers.entries());
    }
    return undiciFetch(url, reqInit);
}

Platform.shim.fetch = ytFetch;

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
        extractors: Array.from(player.extractors.store.values(), (e) => e.identifier),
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

function sanitizeSpotifyText(text) {
    if (typeof text !== 'string') return text;
    return text.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeSpotifyUrl(query) {
    if (typeof query !== 'string') return '';
    const trimmed = query.trim();
    if (!trimmed) return '';

    // URIs de Spotify: spotify:track:<id>, spotify:album:<id>, spotify:playlist:<id>, spotify:artist:<id>, spotify:user:<user>:playlist:<id>
    const uriMatch = trimmed.match(/^spotify:(?:user:[^:]+:)?(tracks?|albums?|playlists?|artists?):([a-zA-Z0-9]+)/i);
    if (uriMatch) {
        const type = uriMatch[1].toLowerCase().replace(/s$/, '');
        const id = uriMatch[2];
        return `https://open.spotify.com/${type}/${id}`;
    }

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return trimmed;
        const host = parsed.hostname.toLowerCase();
        const spotifyHosts = ['open.spotify.com', 'play.spotify.com', 'embed.spotify.com', 'spotify.com', 'www.spotify.com'];
        if (!spotifyHosts.includes(host)) return trimmed;

        // Soporte para https://embed.spotify.com/?uri=spotify:track:...
        const uriParam = parsed.searchParams.get('uri');
        if (uriParam && /^spotify:/i.test(uriParam)) {
            return normalizeSpotifyUrl(uriParam);
        }

        // Normalizar segmentos: quitar /embed, /intl-*, /user/<usuario>, y plurales (/tracks -> /track)
        const segments = parsed.pathname.split('/').filter(Boolean);
        let idx = 0;
        while (idx < segments.length) {
            const seg = segments[idx].toLowerCase();
            if (seg === 'embed' || /^intl-[a-z0-9_-]+$/i.test(seg)) {
                idx += 1;
                continue;
            }
            if (seg === 'user' && idx + 1 < segments.length) {
                idx += 2;
                continue;
            }
            break;
        }

        if (idx + 1 < segments.length) {
            const rawType = segments[idx].toLowerCase();
            const id = segments[idx + 1];
            const typeMap = {
                track: 'track',
                tracks: 'track',
                album: 'album',
                albums: 'album',
                playlist: 'playlist',
                playlists: 'playlist',
                artist: 'artist',
                artists: 'artist'
            };
            const normalizedType = typeMap[rawType];
            if (normalizedType && /^[a-zA-Z0-9]+$/.test(id)) {
                return `https://open.spotify.com/${normalizedType}/${id}`;
            }
        }
    } catch {}

    return trimmed;
}

function isNormalizedSpotifyUrl(url) {
    return typeof url === 'string' && /^https:\/\/open\.spotify\.com\/(track|album|playlist|artist)\/[a-zA-Z0-9]+$/i.test(url);
}

function buildBridgeQuery(track) {
    const rawTitle = sanitizeSpotifyText(track?.title || '');
    const rawAuthor = sanitizeSpotifyText(track?.author || '');
    const isUnknownAuthor = !rawAuthor || /^unknown\s*(artist|author)?$/i.test(rawAuthor);

    let base = rawTitle;
    if (!isUnknownAuthor) {
        const titleLower = rawTitle.toLowerCase();
        const authorLower = rawAuthor.toLowerCase();
        if (!titleLower.includes(authorLower)) {
            base = rawTitle ? `${rawAuthor} - ${rawTitle}` : rawAuthor;
        }
    }

    if (!base) return '';
    if (/\bofficial\s+audio\b/i.test(base)) {
        return base;
    }
    return `${base} official audio`;
}

// Parche para SpotifyExtractor: asegura el reconocimiento de URLs/URIs de Spotify y
// no intercepta búsquedas generales por texto cuando no hay credenciales API.
const origSpotifyValidate = SpotifyExtractor.prototype.validate;
SpotifyExtractor.prototype.validate = async function (query, type) {
    if (typeof query !== 'string') return false;
    const normalized = normalizeSpotifyUrl(query);
    if (isNormalizedSpotifyUrl(normalized)) {
        return true;
    }
    const host = safeGetHostname(query);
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

// Parche para SpotifyExtractor.handle: normaliza URLs/URIs, soporta /artist/<id> y sanitiza \u00A0
const origSpotifyHandle = SpotifyExtractor.prototype.handle;
SpotifyExtractor.prototype.handle = async function (query, context) {
    const normalizedQuery = normalizeSpotifyUrl(query);
    const artistMatch = normalizedQuery.match(/^https:\/\/open\.spotify\.com\/artist\/([a-zA-Z0-9]+)$/i);

    if (artistMatch) {
        const artistId = artistMatch[1];
        const artistData = await this._lib?.getData?.(normalizedQuery, context?.requestOptions).catch(() => null);
        if (!artistData || !Array.isArray(artistData.trackList) || artistData.trackList.length === 0) {
            return typeof this.createResponse === 'function' ? this.createResponse() : { playlist: null, tracks: [] };
        }

        const artistName = sanitizeSpotifyText(artistData.name ?? artistData.title ?? 'Spotify Artist') || 'Spotify Artist';
        const thumbnail =
            artistData.coverArt?.sources?.[0]?.url ||
            artistData.visuals?.avatarImage?.sources?.[0]?.url ||
            'https://www.scdn.co/i/_global/twitter_card-default.jpg';

        const playlist = new Playlist(this.context?.player, {
            title: artistName,
            description: sanitizeSpotifyText(artistData.title ?? artistName) || '',
            thumbnail,
            type: 'playlist',
            source: 'spotify',
            author: {
                name: artistName,
                url: normalizedQuery
            },
            tracks: [],
            id: artistData.id || artistId,
            url: normalizedQuery,
            rawPlaylist: artistData
        });

        const tracks = artistData.trackList.map((m) => {
            const trackTitle = sanitizeSpotifyText(m.title ?? '') || 'Unknown Track';
            const trackAuthor = sanitizeSpotifyText(m.subtitle || artistName || 'Unknown Artist') || 'Unknown Artist';
            const trackUrl = m.uri
                ? normalizeSpotifyUrl(m.uri)
                : (m.uid ? `https://open.spotify.com/track/${m.uid}` : normalizedQuery);

            const t = new Track(this.context?.player, {
                title: trackTitle,
                description: `${trackTitle} by ${trackAuthor}`,
                author: trackAuthor,
                url: trackUrl,
                thumbnail,
                duration: Util.buildTimeCode(Util.parseMS(m.duration ?? 0)),
                views: 0,
                requestedBy: context?.requestedBy,
                playlist,
                source: 'spotify',
                queryType: QueryType.SPOTIFY_SONG,
                metadata: {
                    source: m,
                    bridge: null
                },
                async requestMetadata() {
                    return {
                        source: m,
                        bridge: null
                    };
                }
            });
            t.extractor = this;
            t.playlist = playlist;
            return t;
        });

        playlist.tracks = tracks;
        return typeof this.createResponse === 'function'
            ? this.createResponse(playlist, tracks)
            : { playlist, tracks };
    }

    let effectiveContext = context;
    const typeMatch = normalizedQuery.match(/^https:\/\/open\.spotify\.com\/(track|album|playlist)\/[a-zA-Z0-9]+$/i);
    if (typeMatch) {
        const inferredType =
            typeMatch[1].toLowerCase() === 'track'
                ? QueryType.SPOTIFY_SONG
                : typeMatch[1].toLowerCase() === 'album'
                    ? QueryType.SPOTIFY_ALBUM
                    : QueryType.SPOTIFY_PLAYLIST;
        if (!context || context.type !== inferredType) {
            effectiveContext = { ...(context || {}), type: inferredType };
        }
    }

    const res = await origSpotifyHandle.call(this, normalizedQuery, effectiveContext);
    if (res?.playlist) {
        if (typeof res.playlist.title === 'string') {
            res.playlist.title = sanitizeSpotifyText(res.playlist.title);
        }
        if (res.playlist.author && typeof res.playlist.author.name === 'string') {
            res.playlist.author.name = sanitizeSpotifyText(res.playlist.author.name);
        }
    }
    if (Array.isArray(res?.tracks)) {
        for (const t of res.tracks) {
            if (t && typeof t.title === 'string') t.title = sanitizeSpotifyText(t.title);
            if (t && typeof t.author === 'string') t.author = sanitizeSpotifyText(t.author);
            if (t && typeof t.url === 'string') t.url = normalizeSpotifyUrl(t.url);
        }
    }
    return res;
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
    const bridgeQuery = buildBridgeQuery(track);
    console.log(`🌉 [YoutubeExtractor.bridge] Puenteando pista: "${track.title}" con query: "${bridgeQuery}"`);
    const res = await this.handle(bridgeQuery, {
        type: QueryType.YOUTUBE_SEARCH,
        requestedBy: track.requestedBy
    });
    const candidates = (res?.tracks || []).slice(0, 3);
    if (candidates.length === 0) {
        console.warn(`⚠️ [YoutubeExtractor.bridge] No se encontró resultado en YouTube para: "${bridgeQuery}"`);
        return null;
    }

    let lastErr = null;
    for (let i = 0; i < candidates.length; i += 1) {
        const ytTrack = candidates[i];
        try {
            const stream = await this.stream(ytTrack);
            if (stream) {
                track.bridgedTrack = ytTrack;
                track.bridgedExtractor = this;
                console.log(`✅ [YoutubeExtractor.bridge] Stream extraído exitosamente (candidato #${i + 1}) para: "${bridgeQuery}"`);
                return stream;
            }
            console.warn(`⚠️ [YoutubeExtractor.bridge] Candidato #${i + 1} devolvió stream nulo: "${ytTrack.title}"`);
        } catch (err) {
            lastErr = err;
            console.warn(`⚠️ [YoutubeExtractor.bridge] Candidato #${i + 1} falló ("${ytTrack.title}"):`, err?.message || err);
        }
    }

    if (lastErr) {
        console.error(`❌ [YoutubeExtractor.bridge ERROR] Fallaron todos los candidatos para "${bridgeQuery}":`, lastErr.stack || lastErr.message);
        throw lastErr;
    }
    return null;
};

// Helper seguro para extraer ID de YouTube sin lanzar excepción en URLs de Spotify/Apple (Bug #3)
function safeExtractYoutubeId(url) {
    if (!url || typeof url !== 'string') return null;
    try {
        const parsed = new URL(url.trim());
        const host = (parsed.hostname || '').toLowerCase();
        if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
            return parsed.pathname.slice(1).split('/')[0] || null;
        }
        if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
            const lowerPath = parsed.pathname.toLowerCase();
            if (lowerPath.startsWith('/shorts/')) {
                return parsed.pathname.slice('/shorts/'.length).split('/')[0] || null;
            }
            if (lowerPath.startsWith('/live/')) {
                return parsed.pathname.slice('/live/'.length).split('/')[0] || null;
            }
            if (lowerPath.startsWith('/embed/')) {
                return parsed.pathname.slice('/embed/'.length).split('/')[0] || null;
            }
            return parsed.searchParams.get('v');
        }
    } catch {}
    return null;
}

// Parche para YoutubeExtractor.prototype.getRelatedTracks (Bugs #2 y #3 + LockupView)
YoutubeExtractor.prototype.getRelatedTracks = async function (track, history) {
    try {
        let videoId = safeExtractYoutubeId(track?.bridgedTrack?.url || track?.url);

        if (!videoId) {
            const query = buildBridgeQuery(track) || `${track?.title || ''} ${track?.author || ''}`.trim();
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
        if (!Array.isArray(next)) return this.createResponse();

        const historyTracks = Array.isArray(history?.tracks)
            ? history.tracks
            : (history?.tracks?.toArray ? history.tracks.toArray() : []);

        const seenIds = new Set(
            historyTracks
                .map(h => safeExtractYoutubeId(h?.bridgedTrack?.url || h?.url))
                .filter(Boolean)
        );
        // Excluir siempre el videoId actual para evitar bucles
        seenIds.add(videoId);

        const tracks = [];
        for (const v of next) {
            let recId = null;
            let title = 'UNKNOWN TITLE';
            let author = 'UNKNOWN AUTHOR';
            let duration = '0:00';
            let thumb = null;
            let live = false;

            if ((v?.type === 'CompactVideo' || v?.type === 'Video') && (v.video_id || v.id)) {
                recId = v.video_id || v.id;
                title = v.title?.toString() || 'UNKNOWN TITLE';
                author = v.author?.name || 'UNKNOWN AUTHOR';
                duration = Util.buildTimeCode(Util.parseMS((v.duration?.seconds ?? 0) * 1000));
                thumb = v.thumbnails?.[0]?.url || null;
                live = Boolean(v.is_live);
            } else if (v?.type === 'LockupView' && v.content_type === 'VIDEO' && v.content_id) {
                recId = v.content_id;
                title = v.metadata?.title?.toString() || 'UNKNOWN TITLE';
                author = v.metadata?.metadata?.metadata_rows?.[0]?.metadata_parts?.[0]?.text?.toString() || 'UNKNOWN AUTHOR';
                const durObj = v.duration;
                if (durObj && typeof durObj.seconds === 'number' && durObj.seconds > 0) {
                    duration = Util.buildTimeCode(Util.parseMS(durObj.seconds * 1000));
                } else if (durObj && typeof durObj.text === 'string' && durObj.text.trim()) {
                    duration = durObj.text.trim();
                } else {
                    duration = '0:00';
                }
                thumb =
                    v.content_image?.image?.[0]?.url ||
                    v.content_image?.primary_thumbnail?.image?.[0]?.url ||
                    null;
                live = false;
            } else {
                continue;
            }

            if (!recId || seenIds.has(recId)) continue;
            seenIds.add(recId);

            const t = new Track(this.context?.player, {
                title,
                description: title,
                author,
                url: `https://www.youtube.com/watch?v=${recId}`,
                thumbnail: thumb || `https://i.ytimg.com/vi/${recId}/hqdefault.jpg`,
                duration,
                views: 0,
                requestedBy: track?.requestedBy,
                source: 'youtube',
                queryType: QueryType.YOUTUBE_VIDEO,
                live
            });
            t.extractor = this;
            tracks.push(t);
        }

        if (!tracks.length) return this.createResponse();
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
    if (isNormalizedSpotifyUrl(normalizeSpotifyUrl(query))) {
        return false;
    }
    const host = safeGetHostname(query);
    if (
        host === 'open.spotify.com' ||
        host === 'play.spotify.com' ||
        host === 'embed.spotify.com' ||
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
function redactDebugMessage(info) {
    const msg = typeof info === 'string' ? info : String(info);
    return msg.replace(/(Provided token:\s*)(\S+)/gi, '$1[REDACTED]');
}

client.on('debug', (info) => {
    const msg = redactDebugMessage(info);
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

// Evita UnhandledEventsWarning en discord-player cuando un extractor emite errores
player.extractors.on('error', (extractor, error) => {
    console.error(`❌ [Extractor Error] ${extractor?.identifier || 'desconocido'}:`, error?.stack || error?.message || error);
});

// Verifica que un stream Readable entregue al menos 1 chunk real antes de pasarlo a FFmpeg.
// Evita que WebStreams perezosos (p. ej. tube.download) fallen con HTTP 403 dentro de FFmpeg sin disparar fallbacks.
function probeReadableStream(stream, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        if (!stream || typeof stream.on !== 'function') {
            return reject(new Error('Stream inválido o no legible'));
        }

        let settled = false;
        let timer = null;

        const cleanup = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            stream.removeListener('data', onData);
            stream.removeListener('error', onError);
            stream.removeListener('end', onEnd);
            stream.removeListener('close', onClose);
        };

        const safeDestroy = () => {
            try {
                // Evita Unhandled 'error' event al destruir un stream tras timeout o cierre prematuro
                stream.on('error', () => {});
                if (typeof stream.destroy === 'function' && !stream.destroyed) {
                    stream.destroy();
                }
            } catch {}
        };

        const onData = (chunk) => {
            if (settled) return;
            if (!chunk || chunk.length === 0) return;

            settled = true;
            cleanup();
            if (typeof stream.pause === 'function') {
                stream.pause();
            }

            const out = new PassThrough({ highWaterMark: 1 << 20 });
            out.write(chunk);

            stream.on('error', (err) => {
                if (!out.destroyed) out.destroy(err);
            });
            out.on('close', () => {
                if (typeof stream.destroy === 'function' && !stream.destroyed) {
                    stream.on('error', () => {});
                    stream.destroy();
                }
            });

            if (stream.readableEnded) {
                out.end();
            } else {
                stream.pipe(out);
            }

            resolve(out);
        };

        const onError = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            safeDestroy();
            reject(err instanceof Error ? err : new Error(String(err)));
        };

        const onEnd = () => {
            if (settled) return;
            settled = true;
            cleanup();
            safeDestroy();
            reject(new Error('El stream finalizó sin entregar ningún byte de audio'));
        };

        const onClose = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error('El stream se cerró antes de entregar datos'));
        };

        timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            safeDestroy();
            reject(new Error(`Timeout sondeando stream tras ${timeoutMs}ms`));
        }, timeoutMs);

        stream.on('data', onData);
        stream.on('error', onError);
        stream.on('end', onEnd);
        stream.on('close', onClose);
    });
}

// Extractor multi-motor para YouTube con sondeo real (probeReadableStream) por método:
// 0. (Si existe YOUTUBE_COOKIE) @distube/ytdl-core v5 autenticado
// 1. Innertube download (VISIONOS)
// 2. Innertube download (IOS)
// 3. @distube/ytdl-core v5 anónimo
// 4. simple-ytdl-core (adaptive multi-step)
// 5. simple-ytdl-core (SABR)
async function customCreateStream(track, ext, deps = {}) {
    const videoId = safeExtractYoutubeId(track?.url);
    if (!videoId) {
        throw new Error(`No se pudo extraer el ID de YouTube para la URL: ${track?.url}`);
    }

    const YtdlClass = deps.Ytdl || Ytdl;
    const fetchImpl = deps.fetch || ytFetch;
    const probeFn = deps.probeReadableStream || probeReadableStream;
    const adaptiveFn = deps.createAdaptiveStreamMultiStep || createAdaptiveStreamMultiStep;
    const sabrFn = deps.createSabrStream || createSabrStream;
    const probeTimeoutMs = typeof deps.probeTimeoutMs === 'number' ? deps.probeTimeoutMs : 15000;
    const rawCookie = deps.cookie !== undefined ? deps.cookie : process.env.YOUTUBE_COOKIE;
    const youtubeCookie = typeof rawCookie === 'string' ? rawCookie.trim() : '';

    const errors = [];
    const downloadOpts = {
        filter: [{ hasAudio: true, hasVideo: false }, { hasAudio: true }],
        quality: Quality?.HighestAudio || 'highestaudio',
        highWaterMark: 1 << 20
    };

    // Intento 0: @distube/ytdl-core v5 autenticado (solo si existe YOUTUBE_COOKIE)
    if (youtubeCookie) {
        try {
            if (typeof YtdlClass !== 'function') {
                throw new Error('@distube/ytdl-core v5 no está instalado (ejecutá npm install)');
            }
            const ytdlAuth = new YtdlClass({ cookie: youtubeCookie, fetch: fetchImpl });
            const rawStream = ytdlAuth.download(videoId, downloadOpts);
            const verifiedStream = await probeFn(rawStream, probeTimeoutMs);
            console.log(`✅ [customCreateStream] Stream verificado vía @distube/ytdl-core v5 (auth) para ${videoId}`);
            return verifiedStream;
        } catch (err) {
            const msg = err?.message || String(err);
            errors.push(`ytdl-v5(auth): ${msg}`);
            console.warn(`⚠️ [customCreateStream ytdl-v5 auth falló para ${videoId}]:`, msg);
        }
    }

    let tube = null;
    const getTube = async () => {
        if (!tube) {
            tube = ext?.innertube || await getInnertube(ext?.options || {});
        }
        return tube;
    };

    // Intento 1: Innertube VISIONOS
    try {
        const activeTube = await getTube();
        const webStream = await activeTube.download(videoId, {
            type: 'audio',
            quality: 'best',
            client: 'VISIONOS'
        });
        if (!webStream) throw new Error('webStream vacío');
        const nodeStream = typeof webStream.on === 'function' ? webStream : Readable.fromWeb(webStream);
        const verifiedStream = await probeFn(nodeStream, probeTimeoutMs);
        console.log(`✅ [customCreateStream] Stream verificado vía Innertube VISIONOS para ${videoId}`);
        return verifiedStream;
    } catch (err) {
        const msg = err?.message || String(err);
        errors.push(`Innertube(VISIONOS): ${msg}`);
        console.warn(`⚠️ [customCreateStream VISIONOS falló para ${videoId}]:`, msg);
    }

    // Intento 2: Innertube IOS
    try {
        const activeTube = await getTube();
        const webStream = await activeTube.download(videoId, {
            type: 'audio',
            quality: 'best',
            client: 'IOS'
        });
        if (!webStream) throw new Error('webStream vacío');
        const nodeStream = typeof webStream.on === 'function' ? webStream : Readable.fromWeb(webStream);
        const verifiedStream = await probeFn(nodeStream, probeTimeoutMs);
        console.log(`✅ [customCreateStream] Stream verificado vía Innertube IOS para ${videoId}`);
        return verifiedStream;
    } catch (err) {
        const msg = err?.message || String(err);
        errors.push(`Innertube(IOS): ${msg}`);
        console.warn(`⚠️ [customCreateStream IOS falló para ${videoId}]:`, msg);
    }

    // Intento 3: @distube/ytdl-core v5 anónimo
    try {
        if (typeof YtdlClass !== 'function') {
            throw new Error('@distube/ytdl-core v5 no está instalado (ejecutá npm install)');
        }
        const ytdlAnon = new YtdlClass({ fetch: fetchImpl });
        const rawStream = ytdlAnon.download(videoId, downloadOpts);
        const verifiedStream = await probeFn(rawStream, probeTimeoutMs);
        console.log(`✅ [customCreateStream] Stream verificado vía @distube/ytdl-core v5 (anon) para ${videoId}`);
        return verifiedStream;
    } catch (err) {
        const msg = err?.message || String(err);
        errors.push(`ytdl-v5(anon): ${msg}`);
        console.warn(`⚠️ [customCreateStream ytdl-v5 anon falló para ${videoId}]:`, msg);
    }

    // Intento 4: simple-ytdl-core adaptive multi-step
    try {
        const activeTube = await getTube();
        const adaptiveStream = await adaptiveFn(activeTube, videoId);
        if (!adaptiveStream) throw new Error('adaptiveStream vacío');
        const verifiedStream = await probeFn(adaptiveStream, probeTimeoutMs);
        console.log(`✅ [customCreateStream] Stream verificado vía simple-ytdl-core (adaptive) para ${videoId}`);
        return verifiedStream;
    } catch (err) {
        const msg = err?.message || String(err);
        errors.push(`simple-ytdl(adaptive): ${msg}`);
        console.warn(`⚠️ [customCreateStream simple-ytdl-core adaptive falló para ${videoId}]:`, msg);
    }

    // Intento 5: simple-ytdl-core SABR
    try {
        const activeTube = await getTube();
        const sabrStream = await sabrFn(activeTube, videoId);
        if (!sabrStream) throw new Error('sabrStream vacío');
        const verifiedStream = await probeFn(sabrStream, probeTimeoutMs);
        console.log(`✅ [customCreateStream] Stream verificado vía simple-ytdl-core (SABR) para ${videoId}`);
        return verifiedStream;
    } catch (err) {
        const msg = err?.message || String(err);
        errors.push(`simple-ytdl(SABR): ${msg}`);
        console.warn(`⚠️ [customCreateStream simple-ytdl-core SABR falló para ${videoId}]:`, msg);
    }

    throw new Error(`Todos los motores de YouTube fallaron para ${videoId}: ${errors.join(' | ')}`);
}

// Hook global para puenteo confiable de audio a YouTube
// Intercepta canciones que provienen de Spotify, Apple Music o fuentes no nativas
// para buscar y extraer su audio de YouTube intentando hasta 3 candidatos.
onBeforeCreateStream(async (track, queryType) => {
    console.log(`🎵 [onBeforeCreateStream] Procesando: "${track.title}" (Fuente: ${track.source || 'desconocida'}, QueryType: ${queryType})`);

    const trackHost = safeGetHostname(track.url);
    const isExternalSource = track.source === 'spotify' ||
                             track.source === 'apple_music' ||
                             trackHost === 'open.spotify.com' ||
                             trackHost === 'play.spotify.com' ||
                             trackHost === 'embed.spotify.com' ||
                             trackHost === 'music.apple.com' ||
                             trackHost === 'apple.com';

    if (isExternalSource) {
        const searchQuery = buildBridgeQuery(track);
        console.log(`🌉 [Audio Bridge] Buscando alternativa en YouTube para: "${searchQuery}"`);

        try {
            const ytExt = player.extractors.store.get(YoutubeExtractor.identifier);
            if (!ytExt) {
                console.error('❌ [Audio Bridge ERROR] Motor de YouTube no disponible en extractores.');
                return null;
            }

            const searchRes = await player.search(searchQuery, { searchEngine: QueryType.YOUTUBE_SEARCH });
            if (!searchRes || searchRes.tracks.length === 0) {
                console.warn(`⚠️ [Audio Bridge] YouTube no devolvió resultados para: "${searchQuery}"`);
                return null;
            }

            const candidates = searchRes.tracks.slice(0, 3);
            for (let i = 0; i < candidates.length; i += 1) {
                const ytTrack = candidates[i];
                console.log(`🎯 [Audio Bridge] Probando candidato #${i + 1}: "${ytTrack.title}" (${ytTrack.url})`);
                try {
                    const stream = await ytExt.stream(ytTrack);
                    if (stream) {
                        track.bridgedTrack = ytTrack;
                        track.bridgedExtractor = ytExt;
                        console.log(`✅ [Audio Bridge] ¡Stream extraído con éxito (candidato #${i + 1}) para "${track.title}"!`);
                        return stream;
                    }
                    console.warn(`⚠️ [Audio Bridge] Candidato #${i + 1} devolvió stream nulo para "${ytTrack.title}"`);
                } catch (candErr) {
                    console.warn(`⚠️ [Audio Bridge] Candidato #${i + 1} falló ("${ytTrack.title}"):`, candErr?.message || candErr);
                }
            }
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

        const ytActive = player.extractors.store.has(YoutubeExtractor.identifier);
        if (!ytActive) {
            console.error('❌ [Startup Check] YoutubeExtractor NO se activó en player.extractors.store. El streaming de YouTube/Spotify no funcionará.');
        } else {
            console.log('✅ [Startup Check] YoutubeExtractor activo y listo.');
        }

        const ffmpegInfo = typeof FFmpeg?.resolveSafe === 'function' ? FFmpeg.resolveSafe() : null;
        if (!ffmpegInfo) {
            console.error('❌ [Startup Check] FFmpeg NO está disponible en el entorno. La transcodificación de audio fallará.');
        } else {
            console.log(`✅ [Startup Check] FFmpeg disponible: ${ffmpegInfo.command || 'OK'}`);
        }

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

    const normalizedSpotify = normalizeSpotifyUrl(trimmed);
    if (isNormalizedSpotifyUrl(normalizedSpotify)) {
        return normalizedSpotify;
    }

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

                if (lowerPath.startsWith('/shorts/') || lowerPath.startsWith('/live/') || lowerPath.startsWith('/embed/')) {
                    const prefixLength = lowerPath.startsWith('/shorts/')
                        ? '/shorts/'.length
                        : lowerPath.startsWith('/live/')
                            ? '/live/'.length
                            : '/embed/'.length;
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

        const botMember = message.guild.members?.me;
        const permissions = botMember ? voiceChannel.permissionsFor?.(botMember) : null;
        if (!permissions || !permissions.has(PermissionsBitField.Flags.Connect) || !permissions.has(PermissionsBitField.Flags.Speak)) {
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
        const isSkippable = Boolean(
            queue && (
                queue.isPlaying() ||
                isQueueBuffering(queue) ||
                Boolean(queue.isTransitioning?.()) ||
                queue.currentTrack != null
            )
        );
        if (!isSkippable) {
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

async function startBot(attempt = 1, options = {}) {
    const rawToken = process.env.DISCORD_TOKEN;
    const token = typeof rawToken === 'string' ? rawToken.trim().replace(/^["']|["']$/g, '') : '';
    if (!token) {
        lastLoginError = 'DISCORD_TOKEN no encontrado o vacío';
        console.error('❌ ERROR CRÍTICO: No se encontró la variable DISCORD_TOKEN en las variables de entorno o archivo .env');
        return null;
    }

    if (client.isReady()) return token;

    const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 25000;
    const scheduleRetry = typeof options.scheduleRetry === 'function'
        ? options.scheduleRetry
        : (fn, delay) => {
            const retryTimer = setTimeout(fn, delay);
            if (typeof retryTimer.unref === 'function') retryTimer.unref();
            return retryTimer;
        };

    console.log(`🔄 Iniciando sesión en Discord (intento #${attempt}, token longitud: ${token.length})...`);
    let loginTimer = null;
    try {
        const loginPromise = client.login(token);
        // Captura rechazos huérfanos si timeoutPromise gana la carrera antes de que loginPromise rechace
        loginPromise.catch(() => {});

        const timeoutPromise = new Promise((_, reject) => {
            loginTimer = setTimeout(() => reject(new Error('LOGIN_TIMEOUT_25S')), timeoutMs);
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
        const errCode = err?.code || '';
        lastLoginError = errMsg;
        console.error(`❌ Error al iniciar sesión en Discord (intento #${attempt}):`, err?.stack || errMsg);

        const isFatalAuthError =
            errCode === 'TokenInvalid' ||
            errCode === 'DisallowedIntents' ||
            errCode === 'InvalidIntents' ||
            /TokenInvalid|DisallowedIntents|An invalid token was provided|Used disallowed intents/i.test(errMsg);

        if (isFatalAuthError) {
            console.error(`🛑 [Fatal Discord Login Error (${errCode || 'Auth/Intents'})]: Deteniendo reintentos automáticos.`);
            return null;
        }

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
        scheduleRetry(() => {
            startBot(attempt + 1, options);
        }, retryDelayMs);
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
    normalizeSpotifyUrl,
    sanitizeSpotifyText,
    buildBridgeQuery,
    probeReadableStream,
    customCreateStream,
    ytFetch,
    ytHttpAgent,
    redactDebugMessage,
    startBot,
    formatTitle,
    truncateTitle,
    clampDiscordMessage,
    formatErrorMessage,
    safeExtractYoutubeId,
    safeGetHostname
};