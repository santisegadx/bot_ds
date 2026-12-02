'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');

const dotenv = require('dotenv');
const express = require('express');
const { Client, PermissionsBitField } = require('discord.js');
const {
    Player,
    QueryType,
    QueueRepeatMode,
    Track,
    BaseExtractor
} = require('discord-player');
const { VoiceConnectionStatus } = require('discord-voip');
const { YoutubeExtractor, YOUTUBE_REGEX } = require('discord-player-youtubei');
const youtubeiJs = require('youtubei.js');
const { SpotifyExtractor, AppleMusicExtractor } = require('@discord-player/extractor');

// ---------------------------------------------------------------------------
// Load ../index.js safely with side-effect spies so unguarded top-level calls
// never bind a real port, open a Discord socket, or load .env during tests.
// ---------------------------------------------------------------------------
const loadGuardReport = {
    dotenvCalls: 0,
    listenCalls: 0,
    loginCalls: 0,
    processGlobalErrorEvents: []
};

const origDotenvConfig = dotenv.config;
const origExpressListen = express.application.listen;
const origClientLogin = Client.prototype.login;
const origProcessOn = process.on;

dotenv.config = function stubbedDotenvConfig() {
    loadGuardReport.dotenvCalls += 1;
    return { parsed: {} };
};
express.application.listen = function stubbedExpressListen() {
    loadGuardReport.listenCalls += 1;
    return { close() {} };
};
Client.prototype.login = async function stubbedClientLogin() {
    loadGuardReport.loginCalls += 1;
    return 'stubbed-token';
};
process.on = function spyProcessOn(event, listener) {
    if (event === 'unhandledRejection' || event === 'uncaughtException') {
        loadGuardReport.processGlobalErrorEvents.push(event);
        return process;
    }
    return origProcessOn.call(this, event, listener);
};

let bot;
try {
    bot = require('../index.js');
} finally {
    dotenv.config = origDotenvConfig;
    express.application.listen = origExpressListen;
    Client.prototype.login = origClientLogin;
    process.on = origProcessOn;
}

// ---------------------------------------------------------------------------
// Helpers & Mock Factories (100% Offline)
// ---------------------------------------------------------------------------
function makeUser(id = 'user-1', tag = 'User#0001') {
    return { id, tag, bot: false, username: tag };
}

function makeMembersCollection(membersList) {
    return {
        size: membersList.length,
        filter(predicate) {
            const filtered = membersList.filter(predicate);
            return makeMembersCollection(filtered);
        }
    };
}

function makeVoiceChannel(id = 'vc-A', membersList = null) {
    const members = membersList || [{ id: 'human-1', user: { bot: false } }];
    return {
        id,
        name: `Channel-${id}`,
        bitrate: 64000,
        members: makeMembersCollection(members),
        permissionsFor() {
            return {
                has(flag) {
                    return (
                        flag === PermissionsBitField.Flags.Connect ||
                        flag === PermissionsBitField.Flags.Speak
                    );
                }
            };
        }
    };
}

function makeTextChannel(id = 'tc-1') {
    const sentMessages = [];
    return {
        id,
        sentMessages,
        async send(content) {
            sentMessages.push(content);
            return { content };
        }
    };
}

function makeGuild(id = 'guild-1', name = 'Test Guild') {
    return {
        id,
        name,
        members: {
            me: {
                id: 'bot-user',
                voice: {
                    async setDeaf() {}
                }
            }
        }
    };
}

function makeMessage({
    content,
    guild,
    voiceChannel = null,
    textChannel = null,
    author = makeUser()
}) {
    const replies = [];
    const edits = [];
    const channel = textChannel || makeTextChannel();

    const msg = {
        content,
        guild,
        channel,
        author,
        member: {
            id: author.id,
            voice: {
                channel: voiceChannel
            }
        },
        replies,
        edits,
        async reply(text) {
            replies.push(text);
            return {
                content: text,
                async edit(newText) {
                    edits.push(newText);
                    return { content: newText };
                }
            };
        }
    };
    return msg;
}

function makeTrack(player, overrides = {}) {
    const t = new Track(player, {
        title: overrides.title || 'Test Song',
        description: overrides.description || 'Test Song',
        author: overrides.author || 'Test Artist',
        url: overrides.url || 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        thumbnail: overrides.thumbnail || 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        duration: overrides.duration || '3:30',
        views: 0,
        requestedBy: overrides.requestedBy || makeUser(),
        source: overrides.source || 'youtube',
        queryType: overrides.queryType || QueryType.YOUTUBE_VIDEO,
        live: Boolean(overrides.live)
    });
    if (overrides.extractor) {
        t.extractor = overrides.extractor;
    }
    if (overrides.bridgedTrack) {
        t.bridgedTrack = overrides.bridgedTrack;
    }
    if (overrides.bridgedExtractor) {
        t.bridgedExtractor = overrides.bridgedExtractor;
    }
    return t;
}

function makeFakeDispatcher(voiceChannel, opts = {}) {
    const dispatcher = new EventEmitter();
    dispatcher.channel = voiceChannel;
    dispatcher.voiceConnection = opts.voiceConnection || Object.assign(new EventEmitter(), {
        state: { status: VoiceConnectionStatus.Ready },
        ping: { udp: 15 }
    });
    dispatcher.audioResource = opts.audioResource !== undefined ? opts.audioResource : null;
    dispatcher.audioPlayer = {
        state: { status: opts.playerStatus || 'idle' }
    };
    dispatcher.endCalls = 0;
    dispatcher.destroyCalls = 0;
    dispatcher.disconnectCalls = 0;
    dispatcher.end = function end() {
        dispatcher.endCalls += 1;
    };
    dispatcher.destroy = function destroy() {
        dispatcher.destroyCalls += 1;
    };
    dispatcher.disconnect = function disconnect() {
        dispatcher.disconnectCalls += 1;
    };
    return dispatcher;
}

function makeNoResultError(message) {
    const err = new Error(message);
    err.name = 'NoResultError';
    err.code = 'ERR_NO_RESULT';
    return err;
}

function makeCompactVideoNode(videoId, title = 'Recommended Track', author = 'Rec Artist', seconds = 185) {
    return {
        type: 'CompactVideo',
        video_id: videoId,
        title: {
            toString() {
                return title;
            }
        },
        author: { name: author },
        duration: { seconds },
        thumbnails: [{ url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` }],
        is_live: false,
        is(cls) {
            return cls === youtubeiJs.YTNodes.CompactVideo || cls === youtubeiJs.YTNodes.Video;
        }
    };
}

async function dispatchMessage(client, message) {
    const handlers = client.listeners('messageCreate');
    assert.ok(handlers.length > 0, 'Expected at least one messageCreate listener on client');
    await Promise.all(handlers.map((fn) => fn(message)));
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------
describe('Discord Music Bot — Offline E2E Verification (Bugs #1–#13)', () => {
    let activeGuilds;

    beforeEach(() => {
        activeGuilds = new Map();
        if (bot.client && bot.client.guilds && bot.client.users) {
            const origResolveGuild = bot.client.guilds.resolve.bind(bot.client.guilds);
            const origResolveGuildId = bot.client.guilds.resolveId.bind(bot.client.guilds);
            const origResolveUser = bot.client.users.resolve.bind(bot.client.users);

            bot.client.guilds._testOrigResolve = origResolveGuild;
            bot.client.guilds._testOrigResolveId = origResolveGuildId;
            bot.client.users._testOrigResolve = origResolveUser;

            bot.client.guilds.resolve = (guild) => {
                if (guild && typeof guild === 'object' && guild.id) {
                    activeGuilds.set(guild.id, guild);
                    return guild;
                }
                return activeGuilds.get(guild) || origResolveGuild(guild);
            };
            bot.client.guilds.resolveId = (guild) => {
                if (guild && typeof guild === 'object' && guild.id) return guild.id;
                if (typeof guild === 'string') return guild;
                return origResolveGuildId(guild);
            };
            bot.client.users.resolve = (user) => {
                if (user && typeof user === 'object' && user.id) return user;
                return origResolveUser(user);
            };
        }
    });

    afterEach(() => {
        if (bot.player && bot.player.nodes && bot.player.nodes.cache) {
            for (const q of Array.from(bot.player.nodes.cache.values())) {
                try {
                    q.delete();
                } catch (_err) {
                    bot.player.nodes.cache.delete(q.id);
                }
            }
        }
        if (bot.guildPlaylists) {
            bot.guildPlaylists.clear();
        }
        if (bot.client && bot.client.guilds && bot.client.guilds._testOrigResolve) {
            bot.client.guilds.resolve = bot.client.guilds._testOrigResolve;
            bot.client.guilds.resolveId = bot.client.guilds._testOrigResolveId;
            delete bot.client.guilds._testOrigResolve;
            delete bot.client.guilds._testOrigResolveId;
        }
        if (bot.client && bot.client.users && bot.client.users._testOrigResolve) {
            bot.client.users.resolve = bot.client.users._testOrigResolve;
            delete bot.client.users._testOrigResolve;
        }
    });

    // -----------------------------------------------------------------------
    // Entrypoint Guard & Exports Contract
    // -----------------------------------------------------------------------
    test('Module Contract: require("../index.js") has no startup side effects and exports handles', () => {
        assert.equal(loadGuardReport.dotenvCalls, 0, 'dotenv.config() must not run on require()');
        assert.equal(loadGuardReport.listenCalls, 0, 'app.listen() must not bind a port on require()');
        assert.equal(loadGuardReport.loginCalls, 0, 'client.login() must not run on require()');
        assert.deepEqual(
            loadGuardReport.processGlobalErrorEvents,
            [],
            'process.on(unhandledRejection/uncaughtException) must not register on require()'
        );

        assert.equal(typeof bot.app, 'function', 'Should export Express app');
        assert.ok(bot.client instanceof Client, 'Should export Discord Client');
        assert.ok(bot.player instanceof Player, 'Should export discord-player Player');
        assert.ok(bot.guildPlaylists instanceof Map, 'Should export guildPlaylists Map');
        assert.equal(typeof bot.feedNextPlaylistTrack, 'function', 'Should export feedNextPlaylistTrack');
        assert.equal(typeof bot.cleanQuery, 'function', 'Should export cleanQuery');
        assert.equal(typeof bot.formatTitle, 'function', 'Should export formatTitle');
        assert.equal(typeof bot.formatErrorMessage, 'function', 'Should export formatErrorMessage');
        assert.equal(typeof bot.safeExtractYoutubeId, 'function', 'Should export safeExtractYoutubeId');
    });

    // -----------------------------------------------------------------------
    // Bug #1: Player queryCache disabled (null)
    // -----------------------------------------------------------------------
    test('Bug #1: player.queryCache is null and consecutive searches retain distinct requestedBy', async () => {
        assert.ok(bot.player, 'player must be exported');
        assert.equal(bot.player.queryCache, null, 'player.queryCache must be null to disable broken cache');

        let handleCallCount = 0;
        class StubSearchExtractor extends BaseExtractor {
            async validate() {
                return true;
            }
            async handle(query, context) {
                handleCallCount += 1;
                const track = makeTrack(this.context.player, {
                    title: `Result for ${query}`,
                    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                    requestedBy: context.requestedBy
                });
                track.extractor = this;
                return this.createResponse(null, [track]);
            }
        }
        StubSearchExtractor.identifier = 'test.bug1.stub.extractor';

        await bot.player.extractors.register(StubSearchExtractor, {});
        try {
            const userA = makeUser('user-a', 'Alice#0001');
            const userB = makeUser('user-b', 'Bob#0002');

            const res1 = await bot.player.search('never gonna give you up', { requestedBy: userA });
            const res2 = await bot.player.search('never gonna give you up', { requestedBy: userB });

            assert.equal(handleCallCount, 2, 'Both searches must hit extractor without stale cache hit');
            assert.equal(res1.tracks.length, 1);
            assert.equal(res2.tracks.length, 1);
            assert.equal(res1.tracks[0].requestedBy.id, 'user-a');
            assert.equal(res2.tracks[0].requestedBy.id, 'user-b');
        } finally {
            await bot.player.extractors.unregister(StubSearchExtractor.identifier);
        }
    });

    // -----------------------------------------------------------------------
    // Bug #2: Track bridging populates track.bridgedTrack & track.bridgedExtractor
    // -----------------------------------------------------------------------
    test('Bug #2: onBeforeCreateStream sets bridgedTrack & bridgedExtractor on Spotify and Apple Music tracks', async (t) => {
        assert.ok(bot.player, 'player must be exported');

        const guild = makeGuild('g-bug2-stream');
        const queue = bot.player.nodes.create(guild);
        const ytId = YoutubeExtractor.identifier;
        const prevYtExt = bot.player.extractors.store.get(ytId);

        const ytTrack = makeTrack(bot.player, {
            title: 'Bridged YT Song',
            author: 'YT Artist',
            url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            source: 'youtube'
        });

        const fakeYtExt = {
            identifier: ytId,
            async stream() {
                return new PassThrough();
            }
        };

        bot.player.extractors.store.set(ytId, fakeYtExt);
        t.mock.method(bot.player, 'search', async () => ({
            tracks: [ytTrack],
            isEmpty: () => false,
            hasPlaylist: () => false
        }));

        try {
            const spotifyTrack = makeTrack(bot.player, {
                title: 'Spotify Song',
                author: 'Spotify Artist',
                url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
                source: 'spotify',
                queryType: QueryType.SPOTIFY_SONG
            });

            const spotifyStream = await queue.onBeforeCreateStream(spotifyTrack, QueryType.SPOTIFY_SONG, queue);
            assert.ok(spotifyStream instanceof PassThrough, 'Should return bridged stream for Spotify track');
            assert.equal(spotifyTrack.bridgedTrack, ytTrack, 'Spotify track must store bridgedTrack');
            assert.equal(spotifyTrack.bridgedExtractor, fakeYtExt, 'Spotify track must store bridgedExtractor');

            const appleTrack = makeTrack(bot.player, {
                title: 'Apple Song',
                author: 'Apple Artist',
                url: 'https://music.apple.com/us/song/test/123456',
                source: 'apple_music',
                queryType: QueryType.APPLE_MUSIC_SONG
            });

            const appleStream = await queue.onBeforeCreateStream(appleTrack, QueryType.APPLE_MUSIC_SONG, queue);
            assert.ok(appleStream instanceof PassThrough, 'Should return bridged stream for Apple Music track');
            assert.equal(appleTrack.bridgedTrack, ytTrack, 'Apple Music track must store bridgedTrack');
            assert.equal(appleTrack.bridgedExtractor, fakeYtExt, 'Apple Music track must store bridgedExtractor');
        } finally {
            if (prevYtExt) {
                bot.player.extractors.store.set(ytId, prevYtExt);
            } else {
                bot.player.extractors.store.delete(ytId);
            }
        }
    });

    test('Bug #2: YoutubeExtractor.prototype.bridge assigns track.bridgedTrack & track.bridgedExtractor', async (t) => {
        assert.ok(bot.player, 'player must be exported');

        const ytExt = new YoutubeExtractor(bot.player.extractors, {});
        const ytTrack = makeTrack(bot.player, {
            title: 'Bridged Video',
            author: 'Artist',
            url: 'https://www.youtube.com/watch?v=kXYiU_JCYtU',
            source: 'youtube'
        });

        const fakeNode = makeCompactVideoNode('kXYiU_JCYtU', 'Bridged Video', 'Artist', 187);
        t.mock.method(youtubeiJs.Innertube, 'create', async () => ({
            async search() {
                return { videos: [fakeNode] };
            },
            async getInfo() {
                return { watch_next_feed: [] };
            },
            actions: {
                async execute() {
                    return {};
                }
            }
        }));

        ytExt.handle = async () => ytExt.createResponse(null, [ytTrack]);
        ytExt.stream = async () => new PassThrough();

        const spotifyTrack = makeTrack(bot.player, {
            title: 'Numb',
            author: 'Linkin Park',
            url: 'https://open.spotify.com/track/2nLtzopw4rPReszdYBJU6h',
            source: 'spotify',
            queryType: QueryType.SPOTIFY_SONG
        });

        const stream = await ytExt.bridge(spotifyTrack);
        assert.ok(stream instanceof PassThrough, 'bridge() should return stream');
        assert.ok(spotifyTrack.bridgedTrack, 'bridge() must assign track.bridgedTrack');
        assert.ok(
            YOUTUBE_REGEX.test(spotifyTrack.bridgedTrack.url),
            'bridgedTrack.url must be a valid YouTube URL'
        );
        assert.equal(spotifyTrack.bridgedExtractor, ytExt, 'bridge() must assign track.bridgedExtractor');
    });

    // -----------------------------------------------------------------------
    // Bug #3 & Bug #2 fallback: safeExtractYoutubeId & getRelatedTracks
    // -----------------------------------------------------------------------
    test('Bug #3: safeExtractYoutubeId handles YouTube formats, Spotify, Apple Music, and invalid inputs', () => {
        assert.equal(typeof bot.safeExtractYoutubeId, 'function', 'safeExtractYoutubeId must be exported');

        assert.equal(bot.safeExtractYoutubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
        assert.equal(bot.safeExtractYoutubeId('https://youtu.be/dQw4w9WgXcQ?si=abc'), 'dQw4w9WgXcQ');
        assert.equal(bot.safeExtractYoutubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
        assert.equal(bot.safeExtractYoutubeId('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'), null);
        assert.equal(bot.safeExtractYoutubeId('https://music.apple.com/us/album/song/123456'), null);
        assert.equal(bot.safeExtractYoutubeId(null), null);
        assert.equal(bot.safeExtractYoutubeId(''), null);
        assert.equal(bot.safeExtractYoutubeId('not-a-url'), null);
    });

    test('Bug #2 & #3: YoutubeExtractor.prototype.getRelatedTracks tolerates mixed Spotify/Apple history and falls back via bridgedTrack or search', async () => {
        assert.ok(bot.player, 'player must be exported');

        const ytExt = new YoutubeExtractor(bot.player.extractors, {});
        const requestedGetInfoIds = [];

        ytExt.innertube = {
            async getInfo(videoId) {
                requestedGetInfoIds.push(videoId);
                return {
                    watch_next_feed: [
                        makeCompactVideoNode('dupSpotify11', 'Already Played Bridged Spotify'),
                        makeCompactVideoNode('dupYoutube22', 'Already Played YouTube'),
                        makeCompactVideoNode('freshRec3333', 'Fresh Recommendation', 'Rec Artist', 210)
                    ]
                };
            }
        };

        // Case A: Bridged Spotify track + mixed history (bridged Spotify, unbridged Apple Music, YouTube)
        const baseBridgedYt = makeTrack(bot.player, {
            url: 'https://www.youtube.com/watch?v=baseVid1111'
        });
        const currentSpotifyTrack = makeTrack(bot.player, {
            title: 'Current Spotify',
            author: 'Artist',
            url: 'https://open.spotify.com/track/current123',
            source: 'spotify',
            bridgedTrack: baseBridgedYt
        });

        const histQueueOwner = bot.player.nodes.create(makeGuild('g-bug3-history'));
        const historyQueue = histQueueOwner.history.tracks;
        historyQueue.add([
            makeTrack(bot.player, {
                url: 'https://open.spotify.com/track/hist1',
                source: 'spotify',
                bridgedTrack: makeTrack(bot.player, { url: 'https://www.youtube.com/watch?v=dupSpotify11' })
            }),
            makeTrack(bot.player, {
                url: 'https://music.apple.com/us/album/hist2/999',
                source: 'apple_music'
            }),
            makeTrack(bot.player, {
                url: 'https://www.youtube.com/watch?v=dupYoutube22',
                source: 'youtube'
            })
        ]);

        const relFromBridged = await ytExt.getRelatedTracks(currentSpotifyTrack, { tracks: historyQueue });
        assert.equal(requestedGetInfoIds[0], 'baseVid1111', 'Should resolve videoId from track.bridgedTrack.url');
        assert.equal(relFromBridged.tracks.length, 1, 'Should filter duplicate history IDs without crashing');
        assert.equal(relFromBridged.tracks[0].url, 'https://www.youtube.com/watch?v=freshRec3333');

        // Case B: Unbridged Apple Music track falls back to search
        const unbridgedAppleTrack = makeTrack(bot.player, {
            title: 'Numb',
            author: 'Linkin Park',
            url: 'https://music.apple.com/us/song/numb/12345',
            source: 'apple_music'
        });
        const fallbackYtMatch = makeTrack(bot.player, {
            title: 'Linkin Park - Numb',
            url: 'https://www.youtube.com/watch?v=kXYiU_JCYtU'
        });
        let handleSearchCalls = 0;
        ytExt.handle = async (query, ctx) => {
            handleSearchCalls += 1;
            assert.equal(ctx.type, QueryType.YOUTUBE_SEARCH);
            assert.ok(query.includes('Numb'));
            return ytExt.createResponse(null, [fallbackYtMatch]);
        };

        const relFromFallback = await ytExt.getRelatedTracks(unbridgedAppleTrack, { tracks: historyQueue });
        assert.equal(handleSearchCalls, 1, 'Should fall back to YouTube search when bridgedTrack is absent');
        assert.equal(unbridgedAppleTrack.bridgedTrack, fallbackYtMatch);
        assert.equal(requestedGetInfoIds[1], 'kXYiU_JCYtU');
        assert.equal(relFromFallback.tracks.length, 1);
        assert.equal(relFromFallback.tracks[0].url, 'https://www.youtube.com/watch?v=freshRec3333');
    });

    // -----------------------------------------------------------------------
    // Bug #4: AppleMusicExtractor.prototype.validate rejects AUTO/AUTO_SEARCH
    // -----------------------------------------------------------------------
    test('Bug #4: AppleMusicExtractor.validate rejects plain text under AUTO/AUTO_SEARCH and accepts Apple Music inputs', async () => {
        const fakeCtx = { options: {} };

        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, 'Linkin Park Numb', QueryType.AUTO_SEARCH),
            false
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, 'Linkin Park Numb', QueryType.AUTO),
            false
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(
                fakeCtx,
                'https://music.apple.com/us/album/meteora/528436018',
                QueryType.AUTO
            ),
            true
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(
                fakeCtx,
                'https://music.apple.com/us/playlist/favorites/pl.u-123',
                QueryType.AUTO_SEARCH
            ),
            true
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, 'Numb', QueryType.APPLE_MUSIC_SONG),
            true
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, 'Meteora', QueryType.APPLE_MUSIC_ALBUM),
            true
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, 'My Mix', QueryType.APPLE_MUSIC_PLAYLIST),
            true
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, 'Numb', QueryType.APPLE_MUSIC_SEARCH),
            true
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, null, QueryType.AUTO),
            false
        );
    });

    // -----------------------------------------------------------------------
    // Bug #5: cleanQuery normalizes YouTube URLs to pass YOUTUBE_REGEX & validate
    // -----------------------------------------------------------------------
    test('Bug #5: cleanQuery normalizes http, m., music., gaming., shorts, and youtu.be URLs for YOUTUBE_REGEX', async () => {
        assert.equal(typeof bot.cleanQuery, 'function', 'cleanQuery must be exported');

        const cases = [
            ['http://youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
            ['https://m.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
            ['https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=123', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
            ['https://gaming.youtube.com/watch?v=dQw4w9WgXcQ&feature=youtu.be', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
            ['https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
            ['http://youtu.be/dQw4w9WgXcQ?si=1', 'https://youtu.be/dQw4w9WgXcQ']
        ];

        const ytCtx = {};
        for (const [input, expected] of cases) {
            const cleaned = bot.cleanQuery(input);
            assert.equal(cleaned, expected, `cleanQuery(${input}) mismatch`);
            assert.equal(YOUTUBE_REGEX.test(cleaned), true, `YOUTUBE_REGEX must match ${cleaned}`);
            assert.equal(
                await YoutubeExtractor.prototype.validate.call(ytCtx, cleaned, QueryType.AUTO),
                true,
                `YoutubeExtractor.validate must accept ${cleaned}`
            );
        }

        assert.equal(bot.cleanQuery('  linkin park numb  '), 'linkin park numb');
    });

    // -----------------------------------------------------------------------
    // Bug #6: Concurrent !play serialized via queue.tasksQueue
    // -----------------------------------------------------------------------
    test('Bug #6: Concurrent !play commands serialize via tasksQueue and invoke queue.node.play once', async (t) => {
        assert.ok(bot.client && bot.player, 'client and player must be exported');

        const guild = makeGuild('g-bug6-race');
        const vc = makeVoiceChannel('vc-race');
        const tc = makeTextChannel('tc-race');
        const user1 = makeUser('u1', 'User1#0001');
        const user2 = makeUser('u2', 'User2#0002');

        const track1 = makeTrack(bot.player, { title: 'Track One', requestedBy: user1 });
        const track2 = makeTrack(bot.player, { title: 'Track Two', requestedBy: user2 });

        t.mock.method(bot.player, 'search', async (query) => {
            await new Promise((r) => setTimeout(r, 15));
            const track = query.includes('one') ? track1 : track2;
            return {
                tracks: [track],
                isEmpty: () => false,
                hasPlaylist: () => false
            };
        });

        let playCalls = 0;
        let buffering = false;
        const origNodesCreate = bot.player.nodes.create.bind(bot.player.nodes);
        t.mock.method(bot.player.nodes, 'create', (g, opts) => {
            const queue = origNodesCreate(g, opts);
            if (!queue._testPatchedBug6) {
                queue._testPatchedBug6 = true;
                queue.connect = async (channel) => {
                    await new Promise((r) => setTimeout(r, 20));
                    queue.dispatcher = makeFakeDispatcher(channel, { playerStatus: 'idle' });
                    return queue;
                };
                queue.node.isBuffering = () => buffering;
                queue.node.play = async () => {
                    playCalls += 1;
                    // Simulate buffering state where isPlaying() is still false!
                    buffering = true;
                    await new Promise((r) => setTimeout(r, 25));
                };
            }
            return queue;
        });

        const msg1 = makeMessage({ content: '!play track one', guild, voiceChannel: vc, textChannel: tc, author: user1 });
        const msg2 = makeMessage({ content: '!play track two', guild, voiceChannel: vc, textChannel: tc, author: user2 });

        await Promise.all([dispatchMessage(bot.client, msg1), dispatchMessage(bot.client, msg2)]);

        const queue = bot.player.nodes.get(guild);
        assert.ok(queue, 'Queue should exist');
        assert.equal(playCalls, 1, 'queue.node.play must be invoked exactly once for concurrent !play calls');
        assert.equal(queue.tasksQueue.size, 0, 'tasksQueue must be fully drained/released');

        const queuedTitles = queue.tracks.toArray().map((tr) => tr.title);
        assert.deepEqual(queuedTitles, ['Track One', 'Track Two'], 'Both tracks must be queued in arrival order');
    });

    test('Bug #6: Waiting !play handles queue.deleted cleanly if !stop deletes the queue', async (t) => {
        assert.ok(bot.client && bot.player, 'client and player must be exported');

        const guild = makeGuild('g-bug6-deleted');
        const vc = makeVoiceChannel('vc-del');
        const tc = makeTextChannel('tc-del');
        const user = makeUser('u-del', 'UserDel#0001');
        const track1 = makeTrack(bot.player, { title: 'Track A', requestedBy: user });
        const track2 = makeTrack(bot.player, { title: 'Track B', requestedBy: user });

        t.mock.method(bot.player, 'search', async (q) => ({
            tracks: [q.includes('one') ? track1 : track2],
            isEmpty: () => false,
            hasPlaylist: () => false
        }));

        let playCalls = 0;
        let releaseConnect;
        const connectBarrier = new Promise((resolve) => {
            releaseConnect = resolve;
        });

        const origNodesCreate = bot.player.nodes.create.bind(bot.player.nodes);
        t.mock.method(bot.player.nodes, 'create', (g, opts) => {
            const queue = origNodesCreate(g, opts);
            if (!queue._testPatchedDel) {
                queue._testPatchedDel = true;
                let firstConnect = true;
                queue.connect = async (channel) => {
                    queue.dispatcher = makeFakeDispatcher(channel);
                    if (firstConnect) {
                        firstConnect = false;
                        await connectBarrier;
                    }
                    return queue;
                };
                queue.node.play = async () => {
                    playCalls += 1;
                };
            }
            return queue;
        });

        const msg1 = makeMessage({ content: '!play one', guild, voiceChannel: vc, textChannel: tc, author: user });
        const msg2 = makeMessage({ content: '!play two', guild, voiceChannel: vc, textChannel: tc, author: user });

        const p1 = dispatchMessage(bot.client, msg1);
        await new Promise((r) => setTimeout(r, 15));
        const p2 = dispatchMessage(bot.client, msg2);
        await new Promise((r) => setTimeout(r, 15));

        const activeQueue = bot.player.nodes.get(guild);
        assert.ok(activeQueue);
        activeQueue.delete();
        releaseConnect();

        await assert.doesNotReject(Promise.all([p1, p2]));
        assert.equal(playCalls, 0, 'Deleted queue must not invoke queue.node.play');
    });

    // -----------------------------------------------------------------------
    // Bug #7: feedNextPlaylistTrack in playerFinish & playerSkip
    // -----------------------------------------------------------------------
    test('Bug #7: playerFinish and playerSkip feed guildPlaylists before Autoplay/emptyQueue and survive >10 skips', () => {
        assert.ok(bot.player && bot.guildPlaylists, 'player and guildPlaylists must be exported');

        const guild = makeGuild('g-bug7');
        const queue = bot.player.nodes.create(guild);
        queue.setRepeatMode(QueueRepeatMode.AUTOPLAY);

        const playlistTracks = Array.from({ length: 12 }, (_, idx) =>
            makeTrack(bot.player, { title: `Playlist Track ${idx + 1}` })
        );
        bot.guildPlaylists.set(guild.id, {
            title: 'Large Mix',
            tracks: [...playlistTracks],
            totalCount: 12,
            channel: makeTextChannel()
        });

        // 1. Emit playerFinish with 0 tracks in queue.tracks
        const finishedTrack = makeTrack(bot.player, { title: 'Finished Intro' });
        bot.player.events.emit('playerFinish', queue, finishedTrack);
        assert.equal(queue.tracks.size, 2, 'playerFinish must replenish queue.tracks up to 2');
        assert.equal(bot.guildPlaylists.get(guild.id).tracks.length, 10);

        // 2. Repeatedly skip through remaining >10 playlist tracks with AUTOPLAY active
        const consumedTitles = [];
        for (let i = 0; i < 12; i += 1) {
            const next = queue.tracks.dispatch();
            assert.ok(next, `Expected next track on skip iteration ${i + 1}`);
            consumedTitles.push(next.title);
            bot.player.events.emit('playerSkip', queue, next, 'MANUAL', 'skip test');
        }

        assert.deepEqual(
            consumedTitles,
            playlistTracks.map((tr) => tr.title),
            'All 12 tracks from guildPlaylists must be fed in exact order during repeated skips'
        );
        assert.equal(bot.guildPlaylists.get(guild.id).tracks.length, 0);
        assert.equal(queue.tracks.size, 0);
    });

    // -----------------------------------------------------------------------
    // Bug #8: Same voice channel enforcement across !play, !skip, !stop, !autoplay
    // -----------------------------------------------------------------------
    test('Bug #8: !play, !skip, !stop, and !autoplay reject disconnected or different-VC users without wiping state', async (t) => {
        assert.ok(bot.client && bot.player && bot.guildPlaylists, 'exports required');

        const guild = makeGuild('g-bug8');
        const vcA = makeVoiceChannel('vc-A', [{ id: 'human-a', user: { bot: false } }]);
        const vcB = makeVoiceChannel('vc-B', [{ id: 'human-b', user: { bot: false } }]);
        const tc = makeTextChannel('tc-8');

        const queue = bot.player.nodes.create(guild);
        const dispatcher = makeFakeDispatcher(vcA, {
            audioResource: { ended: false },
            playerStatus: 'playing'
        });
        queue.dispatcher = dispatcher;
        queue.__current = makeTrack(bot.player, { title: 'Active Track' });

        let connectCalls = 0;
        queue.connect = async () => {
            connectCalls += 1;
            return queue;
        };
        let skipCalls = 0;
        queue.node.skip = () => {
            skipCalls += 1;
            return true;
        };
        let repeatModeCalls = 0;
        const origSetRepeatMode = queue.setRepeatMode.bind(queue);
        queue.setRepeatMode = (mode) => {
            repeatModeCalls += 1;
            return origSetRepeatMode(mode);
        };
        let deleteCalls = 0;
        const origDelete = queue.delete.bind(queue);
        queue.delete = () => {
            deleteCalls += 1;
            return origDelete();
        };

        bot.guildPlaylists.set(guild.id, {
            title: 'Active Playlist',
            tracks: [makeTrack(bot.player, { title: 'Pending 1' })],
            totalCount: 2,
            channel: tc
        });

        t.mock.method(bot.player, 'search', async () => ({
            tracks: [makeTrack(bot.player, { title: 'Intruder Track' })],
            isEmpty: () => false,
            hasPlaylist: () => false
        }));

        // Different VC user (vc-B)
        for (const cmd of ['!play intruder', '!skip', '!autoplay', '!stop']) {
            const msg = makeMessage({ content: cmd, guild, voiceChannel: vcB, textChannel: tc });
            await dispatchMessage(bot.client, msg);
            const replyOrEdit = msg.edits.length > 0 ? msg.edits[msg.edits.length - 1] : msg.replies[msg.replies.length - 1];
            assert.ok(replyOrEdit, `Expected response for ${cmd} from vc-B`);
            assert.ok(
                replyOrEdit.toLowerCase().includes('canal de voz'),
                `Expected voice channel rejection for ${cmd}, got: ${replyOrEdit}`
            );
        }

        // Disconnected user (voiceChannel = null)
        for (const cmd of ['!play intruder', '!skip', '!autoplay', '!stop']) {
            const msg = makeMessage({ content: cmd, guild, voiceChannel: null, textChannel: tc });
            await dispatchMessage(bot.client, msg);
            assert.ok(msg.replies.length > 0, `Expected rejection reply for ${cmd} when disconnected`);
        }

        assert.equal(connectCalls, 0, 'Intruder must not move bot to vc-B');
        assert.equal(skipCalls, 0, 'Intruder must not skip active track');
        assert.equal(repeatModeCalls, 0, 'Intruder must not toggle autoplay');
        assert.equal(deleteCalls, 0, 'Intruder must not delete active queue');
        assert.equal(bot.guildPlaylists.has(guild.id), true, '!stop from wrong VC must NOT wipe guildPlaylists');
    });

    test('Bug #8: !play allows channel takeover when old channel has 0 non-bot members', async (t) => {
        assert.ok(bot.client && bot.player, 'exports required');

        const guild = makeGuild('g-bug8-takeover');
        const emptyVcA = makeVoiceChannel('vc-A-empty', [{ id: 'bot-1', user: { bot: true } }]);
        const vcB = makeVoiceChannel('vc-B', [{ id: 'human-b', user: { bot: false } }]);
        const tc = makeTextChannel('tc-takeover');

        const queue = bot.player.nodes.create(guild);
        queue.dispatcher = makeFakeDispatcher(emptyVcA, {
            audioResource: null,
            playerStatus: 'idle'
        });

        let connectedTo = null;
        queue.connect = async (channel) => {
            connectedTo = channel.id;
            queue.dispatcher.channel = channel;
            return queue;
        };
        let playCalls = 0;
        queue.node.play = async () => {
            playCalls += 1;
        };

        t.mock.method(bot.player, 'search', async () => ({
            tracks: [makeTrack(bot.player, { title: 'Takeover Song' })],
            isEmpty: () => false,
            hasPlaylist: () => false
        }));

        const msg = makeMessage({ content: '!play takeover song', guild, voiceChannel: vcB, textChannel: tc });
        await dispatchMessage(bot.client, msg);

        assert.equal(connectedTo, 'vc-B', 'Should allow takeover when old channel has 0 non-bot members');
        assert.equal(playCalls, 1);
    });

    // -----------------------------------------------------------------------
    // Bug #9: 2000-character limit on errors (formatErrorMessage, playerError, !play) and !queue
    // -----------------------------------------------------------------------
    test('Bug #9: formatErrorMessage truncates multi-line NoResultError to single line <= 200 chars', () => {
        assert.equal(typeof bot.formatErrorMessage, 'function', 'formatErrorMessage must be exported');

        const longStackMsg =
            'Could not extract stream for this track\n\nError: inner failure\n' +
            '    at Object.<anonymous> (/home/render/secret/app/index.js:123:45)\n' +
            'x'.repeat(2500);
        const noResultErr = makeNoResultError(longStackMsg);
        const formatted = bot.formatErrorMessage(noResultErr);

        assert.equal(formatted.includes('\n'), false, 'Formatted error must be single-line');
        assert.ok(formatted.length <= 200, `Expected <= 200 chars, got ${formatted.length}`);
        assert.equal(formatted, 'Could not extract stream for this track');

        const longSingleLine = new Error('A'.repeat(300));
        const truncated = bot.formatErrorMessage(longSingleLine);
        assert.ok(truncated.length <= 200, 'Long single line must truncate to <= 200 chars');
        assert.ok(truncated.endsWith('...'), 'Truncated error should end with "..."');

        assert.equal(bot.formatErrorMessage(null), 'Error desconocido');
    });

    test('Bug #9: playerError and !play error paths stay < 2000 chars even with massive stack/query', async (t) => {
        assert.ok(bot.client && bot.player, 'exports required');

        const guild = makeGuild('g-bug9-err');
        const vc = makeVoiceChannel('vc-9');
        const tc = makeTextChannel('tc-9');
        const queue = bot.player.nodes.create(guild, { metadata: { channel: tc } });
        const longTrack = makeTrack(bot.player, { title: 'Test Track' });

        const giantError = makeNoResultError(
            `${'Fatal stream error '.repeat(25)}\n\nStack trace line 1\n${'z'.repeat(2500)}`
        );

        bot.player.events.emit('playerError', queue, giantError, longTrack);
        assert.equal(tc.sentMessages.length, 1);
        assert.ok(tc.sentMessages[0].length < 2000, 'playerError message must be < 2000 chars');
        assert.equal(tc.sentMessages[0].includes('Stack trace line 1'), false);

        // !play search error with giant stack + giant query (>2000 chars)
        t.mock.method(bot.player, 'search', async () => {
            throw giantError;
        });

        const hugeQuery = 'q'.repeat(2100);
        const msg = makeMessage({ content: `!play ${hugeQuery}`, guild, voiceChannel: vc, textChannel: tc });
        await dispatchMessage(bot.client, msg);

        assert.ok(msg.replies.length >= 1);
        assert.ok(msg.replies[0].length < 2000, 'Echoed searching reply must stay < 2000 chars');
        assert.ok(msg.edits.length >= 1);
        assert.ok(msg.edits[0].length < 2000, '!play error edit must stay < 2000 chars');
    });

    test('Bug #9: !queue paginates to max 10 upcoming tracks and stays <= 1950 chars', async () => {
        assert.ok(bot.client && bot.player, 'exports required');

        const guild = makeGuild('g-bug9-queue');
        const vc = makeVoiceChannel('vc-q');
        const tc = makeTextChannel('tc-q');
        const queue = bot.player.nodes.create(guild);
        queue.dispatcher = makeFakeDispatcher(vc, {
            audioResource: { ended: false },
            playerStatus: 'playing'
        });
        queue.__current = makeTrack(bot.player, { title: 'Current Song', duration: '3:00' });

        for (let i = 1; i <= 25; i += 1) {
            queue.addTrack(makeTrack(bot.player, { title: `Upcoming Song ${i}`, duration: '3:00' }));
        }

        const msg25 = makeMessage({ content: '!queue', guild, voiceChannel: vc, textChannel: tc });
        await dispatchMessage(bot.client, msg25);

        assert.equal(msg25.replies.length, 1);
        const res25 = msg25.replies[0];
        assert.ok(res25.length <= 1950, `Expected <= 1950 chars, got ${res25.length}`);
        assert.ok(res25.includes('10. **Upcoming Song 10**'), 'Should include 10th upcoming track');
        assert.equal(res25.includes('11. **Upcoming Song 11**'), false, 'Must not include 11th upcoming track');
        assert.ok(res25.includes('15'), 'Should report 15 remaining tracks');

        // Extreme title lengths (>250 chars each across 10 tracks)
        queue.tracks.clear();
        for (let i = 1; i <= 10; i += 1) {
            queue.addTrack(
                makeTrack(bot.player, { title: `LongTitle_${i}_` + 'X'.repeat(250), duration: '4:00' })
            );
        }

        const msgLong = makeMessage({ content: '!queue', guild, voiceChannel: vc, textChannel: tc });
        await dispatchMessage(bot.client, msgLong);

        assert.equal(msgLong.replies.length, 1);
        assert.ok(
            msgLong.replies[0].length <= 1950,
            `!queue with long titles must stay <= 1950 chars, got ${msgLong.replies[0].length}`
        );
    });

    // -----------------------------------------------------------------------
    // Bug #10: !queue and !stop during buffering, transitioning, and idle-connected states
    // -----------------------------------------------------------------------
    test('Bug #10: !queue displays queue/loading info during buffering and transitioning states', async () => {
        assert.ok(bot.client && bot.player, 'exports required');

        const guild = makeGuild('g-bug10-queue');
        const vc = makeVoiceChannel('vc-10');
        const tc = makeTextChannel('tc-10');
        const queue = bot.player.nodes.create(guild);
        queue.dispatcher = makeFakeDispatcher(vc, { audioResource: null, playerStatus: 'buffering' });
        queue.node.isBuffering = () => true;
        queue.__current = null;
        queue.addTrack(makeTrack(bot.player, { title: 'Buffered Track 1', duration: '2:45' }));

        const msgBuffering = makeMessage({ content: '!queue', guild, voiceChannel: vc, textChannel: tc });
        await dispatchMessage(bot.client, msgBuffering);

        assert.equal(msgBuffering.replies.length, 1);
        assert.equal(
            msgBuffering.replies[0].includes('No hay ninguna canción en la cola'),
            false,
            '!queue must work while buffering'
        );
        assert.ok(msgBuffering.replies[0].includes('Buffered Track 1'));
        assert.equal(msgBuffering.replies[0].includes('(undefined)'), false);
    });

    test('Bug #10: !stop cleans guildPlaylists and calls queue.delete() during buffering and idle-connected states', async () => {
        assert.ok(bot.client && bot.player && bot.guildPlaylists, 'exports required');

        // Case 1: Buffering state (isPlaying() === false)
        const guild1 = makeGuild('g-bug10-stop-buf');
        const vc1 = makeVoiceChannel('vc-10-1');
        const q1 = bot.player.nodes.create(guild1);
        q1.dispatcher = makeFakeDispatcher(vc1, { audioResource: null, playerStatus: 'buffering' });
        q1.node.isBuffering = () => true;
        let q1Deleted = 0;
        const origDel1 = q1.delete.bind(q1);
        q1.delete = () => {
            q1Deleted += 1;
            return origDel1();
        };
        bot.guildPlaylists.set(guild1.id, { title: 'PL1', tracks: [], totalCount: 1, channel: makeTextChannel() });

        const msgBuf = makeMessage({ content: '!stop', guild: guild1, voiceChannel: vc1 });
        await dispatchMessage(bot.client, msgBuf);
        assert.equal(q1Deleted, 1, '!stop must delete queue during buffering state');
        assert.equal(bot.guildPlaylists.has(guild1.id), false, '!stop must delete guildPlaylists');

        // Case 2: Idle-connected state (connection & channel exist, isPlaying() === false, tracks.size === 0)
        const guild2 = makeGuild('g-bug10-stop-idle');
        const vc2 = makeVoiceChannel('vc-10-2');
        const q2 = bot.player.nodes.create(guild2);
        q2.dispatcher = makeFakeDispatcher(vc2, { audioResource: null, playerStatus: 'idle' });
        q2.node.isBuffering = () => false;
        let q2Deleted = 0;
        const origDel2 = q2.delete.bind(q2);
        q2.delete = () => {
            q2Deleted += 1;
            return origDel2();
        };
        bot.guildPlaylists.set(guild2.id, { title: 'PL2', tracks: [], totalCount: 1, channel: makeTextChannel() });

        const msgIdle = makeMessage({ content: '!stop', guild: guild2, voiceChannel: vc2 });
        await dispatchMessage(bot.client, msgIdle);
        assert.equal(q2Deleted, 1, '!stop must delete queue during idle-connected state');
        assert.equal(bot.guildPlaylists.has(guild2.id), false);
    });

    // -----------------------------------------------------------------------
    // Bug #11: clientReady registers SpotifyExtractor with credentials & AppleMusicExtractor
    // -----------------------------------------------------------------------
    test('Bug #11: clientReady passes SPOTIFY_CLIENT_ID/SECRET (and DP_SPOTIFY_* fallback) to SpotifyExtractor and registers AppleMusicExtractor', async (t) => {
        assert.ok(bot.client && bot.player, 'exports required');

        const rawListeners = bot.client.rawListeners('clientReady');
        assert.ok(rawListeners.length > 0, 'clientReady listener must be registered');
        const readyFn = rawListeners[0].listener || rawListeners[0];

        const prevEnv = {
            SPOTIFY_CLIENT_ID: process.env.SPOTIFY_CLIENT_ID,
            SPOTIFY_CLIENT_SECRET: process.env.SPOTIFY_CLIENT_SECRET,
            DP_SPOTIFY_CLIENT_ID: process.env.DP_SPOTIFY_CLIENT_ID,
            DP_SPOTIFY_CLIENT_SECRET: process.env.DP_SPOTIFY_CLIENT_SECRET
        };
        const prevUser = bot.client.user;
        bot.client.user = { tag: 'TestMusicBot#0001' };

        const registeredCalls = [];
        t.mock.method(bot.player.extractors, 'register', async (ExtractorClass, opts) => {
            registeredCalls.push({ ExtractorClass, opts });
            return { identifier: ExtractorClass.identifier };
        });

        try {
            // Primary env vars
            process.env.SPOTIFY_CLIENT_ID = 'primary-spotify-id';
            process.env.SPOTIFY_CLIENT_SECRET = 'primary-spotify-secret';
            delete process.env.DP_SPOTIFY_CLIENT_ID;
            delete process.env.DP_SPOTIFY_CLIENT_SECRET;

            await readyFn();

            const spotifyCallPrimary = registeredCalls.find((c) => c.ExtractorClass === SpotifyExtractor);
            const appleCallPrimary = registeredCalls.find((c) => c.ExtractorClass === AppleMusicExtractor);
            assert.ok(spotifyCallPrimary, 'SpotifyExtractor must be registered via player.extractors.register');
            assert.equal(spotifyCallPrimary.opts.clientId, 'primary-spotify-id');
            assert.equal(spotifyCallPrimary.opts.clientSecret, 'primary-spotify-secret');
            assert.ok(appleCallPrimary, 'AppleMusicExtractor must be registered via player.extractors.register');

            // Fallback DP_SPOTIFY_* env vars
            registeredCalls.length = 0;
            delete process.env.SPOTIFY_CLIENT_ID;
            delete process.env.SPOTIFY_CLIENT_SECRET;
            process.env.DP_SPOTIFY_CLIENT_ID = 'dp-spotify-id';
            process.env.DP_SPOTIFY_CLIENT_SECRET = 'dp-spotify-secret';

            await readyFn();

            const spotifyCallFallback = registeredCalls.find((c) => c.ExtractorClass === SpotifyExtractor);
            assert.ok(spotifyCallFallback, 'SpotifyExtractor must be registered on fallback check');
            assert.equal(spotifyCallFallback.opts.clientId, 'dp-spotify-id');
            assert.equal(spotifyCallFallback.opts.clientSecret, 'dp-spotify-secret');
        } finally {
            bot.client.user = prevUser;
            for (const [k, v] of Object.entries(prevEnv)) {
                if (v === undefined) {
                    delete process.env[k];
                } else {
                    process.env[k] = v;
                }
            }
        }
    });

    // -----------------------------------------------------------------------
    // Bug #12: formatTitle removes Markdown escapes without orphan backslashes
    // -----------------------------------------------------------------------
    test('Bug #12: formatTitle strips escaped Markdown without leaving orphan backslashes', () => {
        assert.equal(typeof bot.formatTitle, 'function', 'formatTitle must be exported');

        assert.equal(bot.formatTitle('Canción \\*Official\\_Video\\* \\~ Remix'), 'Canción OfficialVideo  Remix');
        assert.equal(bot.formatTitle('Track \\| \\`Live\\` \\\\ Edit'), 'Track | Live \\ Edit');
        assert.equal(bot.formatTitle(''), 'Canción');
        assert.equal(bot.formatTitle(null), 'Canción');

        if (bot.player) {
            const track = makeTrack(bot.player, { title: 'Canción *Official_Video* ~ `Live` | Remix' });
            const formatted = bot.formatTitle(track.title);
            assert.equal(formatted.includes('\\'), false, `Unexpected orphan backslash in: ${formatted}`);
            assert.equal(formatted, 'Canción OfficialVideo  Live | Remix');
        }
    });

    // -----------------------------------------------------------------------
    // Bug #13: YouTube Mix parser reuses this.innertube safely when this.options is undefined
    // -----------------------------------------------------------------------
    test('Bug #13: YouTube Mix parser reuses this.innertube without failing when this.options is undefined', async (t) => {
        assert.ok(bot.player, 'player must be exported');

        let innertubeCreateCalls = 0;
        t.mock.method(youtubeiJs.Innertube, 'create', async () => {
            innertubeCreateCalls += 1;
            throw new Error('Innertube.create must not be called when this.innertube is present');
        });

        const executeCalls = [];
        const mockExt = {
            options: undefined,
            context: { player: bot.player },
            createResponse: YoutubeExtractor.prototype.createResponse,
            innertube: {
                actions: {
                    async execute(endpoint, payload) {
                        executeCalls.push({ endpoint, payload });
                        return {
                            data: {
                                contents: {
                                    twoColumnWatchNextResults: {
                                        playlist: {
                                            playlist: {
                                                title: 'Mix - Offline Test',
                                                contents: [
                                                    {
                                                        playlistPanelVideoRenderer: {
                                                            videoId: 'abc12345678',
                                                            title: { simpleText: 'Mix Song 1' },
                                                            longBylineText: { runs: [{ text: 'Artist 1' }] },
                                                            lengthText: { simpleText: '3:15' },
                                                            thumbnail: {
                                                                thumbnails: [
                                                                    { url: 'https://i.ytimg.com/vi/abc12345678/hqdefault.jpg' }
                                                                ]
                                                            }
                                                        }
                                                    },
                                                    {
                                                        playlistPanelVideoRenderer: {
                                                            videoId: 'def12345678',
                                                            title: { runs: [{ text: 'Mix Song 2' }] },
                                                            shortBylineText: { runs: [{ text: 'Artist 2' }] },
                                                            lengthText: { simpleText: '4:05' },
                                                            thumbnail: {
                                                                thumbnails: [
                                                                    { url: 'https://i.ytimg.com/vi/def12345678/hqdefault.jpg' }
                                                                ]
                                                            }
                                                        }
                                                    }
                                                ]
                                            }
                                        }
                                    }
                                }
                            }
                        };
                    }
                }
            }
        };

        const mixUrl = 'https://www.youtube.com/watch?v=abc12345678&list=RDabc12345678';
        const res = await YoutubeExtractor.prototype.handle.call(mockExt, mixUrl, {
            requestedBy: makeUser()
        });

        assert.equal(innertubeCreateCalls, 0, 'Must reuse this.innertube rather than creating a new client');
        assert.equal(executeCalls.length, 1);
        assert.equal(executeCalls[0].endpoint, '/next');
        assert.deepEqual(executeCalls[0].payload, {
            playlistId: 'RDabc12345678',
            videoId: 'abc12345678'
        });
        assert.ok(res && res.playlist, 'Should return parsed Playlist');
        assert.equal(res.playlist.title, 'Mix - Offline Test');
        assert.equal(res.tracks.length, 2);
        assert.equal(res.tracks[0].url, 'https://www.youtube.com/watch?v=abc12345678');
        assert.equal(res.tracks[1].url, 'https://www.youtube.com/watch?v=def12345678');
    });

    // -----------------------------------------------------------------------
    // Regression Tests — Adversarial Remediation (Bugs #2, #4, #5, #6, #9)
    // -----------------------------------------------------------------------
    test('Regression Bug #2: GuildQueue.#handleAutoplay falls back to YoutubeExtractor after Spotify/Apple Music empty or throwing getRelatedTracks', async (t) => {
        assert.ok(bot.player, 'player must be exported');

        const guild = makeGuild('g-reg-bug2-autoplay');
        const vc = makeVoiceChannel('vc-reg-bug2');
        vc.isVoiceBased = () => true;

        const ytId = YoutubeExtractor.identifier;
        const prevYtExt = bot.player.extractors.store.get(ytId);

        const ytExt = new YoutubeExtractor(bot.player.extractors, {});
        ytExt.innertube = {
            async getInfo() {
                return {
                    watch_next_feed: [
                        makeCompactVideoNode('ytAutoRec11', 'Autoplay YT Rec', 'YT Rec Artist', 210)
                    ]
                };
            }
        };
        bot.player.extractors.store.set(ytId, ytExt);

        const spotifyExt = new SpotifyExtractor(bot.player.extractors, {});
        spotifyExt.handle = async () => spotifyExt.createResponse();

        const appleExt = new AppleMusicExtractor(bot.player.extractors, {});
        appleExt.handle = async () => {
            throw new Error('Apple Music search failed');
        };

        t.mock.method(bot.client.channels, 'resolve', () => vc);
        t.mock.method(bot.player.voiceUtils, 'connect', async () => makeFakeDispatcher(vc, { playerStatus: 'playing' }));

        const playedTracks = [];
        let notifyPlay = null;
        let emptyQueueCount = 0;
        const onEmptyQueue = (q) => {
            if (q.id === guild.id) emptyQueueCount += 1;
        };
        bot.player.events.on('emptyQueue', onEmptyQueue);

        try {
            const queue = bot.player.nodes.create(guild);
            await queue.connect(vc);
            queue.setRepeatMode(QueueRepeatMode.AUTOPLAY);
            queue.node.play = async (track) => {
                playedTracks.push(track);
                if (notifyPlay) {
                    const resolve = notifyPlay;
                    notifyPlay = null;
                    resolve();
                }
            };

            // Case A: SpotifyExtractor.getRelatedTracks returns empty [] -> falls back to YoutubeExtractor
            const spotifyTrack = makeTrack(bot.player, {
                title: 'Spotify Track',
                author: 'Spot Artist',
                url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
                source: 'spotify',
                queryType: QueryType.SPOTIFY_SONG,
                extractor: spotifyExt,
                bridgedTrack: makeTrack(bot.player, {
                    url: 'https://www.youtube.com/watch?v=baseSpot111'
                })
            });

            const waitSpotifyPlay = new Promise((resolve) => {
                notifyPlay = resolve;
            });
            queue.dispatcher.emit('finish', { metadata: spotifyTrack });
            await waitSpotifyPlay;

            assert.equal(playedTracks.length, 1, 'Autoplay must queue & play YouTube track after Spotify');
            assert.equal(playedTracks[0].title, 'Autoplay YT Rec');
            assert.equal(playedTracks[0].url, 'https://www.youtube.com/watch?v=ytAutoRec11');
            assert.equal(emptyQueueCount, 0, 'emptyQueue must not emit when Spotify falls back to YouTube');

            // Case B: AppleMusicExtractor.getRelatedTracks throws -> falls back to YoutubeExtractor
            const appleTrack = makeTrack(bot.player, {
                title: 'Apple Track',
                author: 'Apple Artist',
                url: 'https://music.apple.com/us/song/test/123456',
                source: 'apple_music',
                queryType: QueryType.APPLE_MUSIC_SONG,
                extractor: appleExt,
                bridgedTrack: makeTrack(bot.player, {
                    url: 'https://www.youtube.com/watch?v=baseApple22'
                })
            });

            const waitApplePlay = new Promise((resolve) => {
                notifyPlay = resolve;
            });
            queue.dispatcher.emit('finish', { metadata: appleTrack });
            await waitApplePlay;

            assert.equal(playedTracks.length, 2, 'Autoplay must queue & play YouTube track after Apple Music');
            assert.equal(playedTracks[1].title, 'Autoplay YT Rec');
            assert.equal(playedTracks[1].url, 'https://www.youtube.com/watch?v=ytAutoRec11');
            assert.equal(emptyQueueCount, 0, 'emptyQueue must not emit when Apple Music falls back to YouTube');
        } finally {
            bot.player.events.off('emptyQueue', onEmptyQueue);
            if (prevYtExt) {
                bot.player.extractors.store.set(ytId, prevYtExt);
            } else {
                bot.player.extractors.store.delete(ytId);
            }
        }
    });

    test('Regression Bug #5: cleanQuery orders v= first, normalizes /live/ and case-insensitive /SHORTS/, and preserves mixed-case IDs', async () => {
        const cases = [
            [
                'https://www.youtube.com/watch?t=30&v=dQw4w9WgXcQ',
                'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30',
                'dQw4w9WgXcQ'
            ],
            [
                'https://m.youtube.com/watch?app=desktop&v=dQw4w9WgXcQ',
                'https://www.youtube.com/watch?v=dQw4w9WgXcQ&app=desktop',
                'dQw4w9WgXcQ'
            ],
            [
                'https://music.youtube.com/watch?list=RD123&v=dQw4w9WgXcQ',
                'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123',
                'dQw4w9WgXcQ'
            ],
            [
                'https://www.youtube.com/live/dQw4w9WgXcQ?si=123',
                'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                'dQw4w9WgXcQ'
            ],
            [
                'HTTP://WWW.YOUTUBE.COM/SHORTS/dQw4w9WgXcQ?feature=share',
                'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                'dQw4w9WgXcQ'
            ],
            [
                'HTTP://MUSIC.YOUTUBE.COM/LIVE/AbCdEf12345?si=xyz',
                'https://www.youtube.com/watch?v=AbCdEf12345',
                'AbCdEf12345'
            ]
        ];

        const ytCtx = {};
        for (const [input, expected, expectedId] of cases) {
            const cleaned = bot.cleanQuery(input);
            assert.equal(cleaned, expected, `cleanQuery mismatch for ${input}`);
            assert.equal(new URL(cleaned).search.startsWith(`?v=${expectedId}`), true, `v= must be first param in ${cleaned}`);
            assert.equal(bot.safeExtractYoutubeId(cleaned), expectedId, `Must preserve mixed-case video ID for ${input}`);
            assert.equal(YOUTUBE_REGEX.test(cleaned), true, `YOUTUBE_REGEX must match ${cleaned}`);
            assert.equal(
                await YoutubeExtractor.prototype.validate.call(ytCtx, cleaned, QueryType.AUTO),
                true,
                `YoutubeExtractor.validate must accept ${cleaned}`
            );
        }
    });

    test('Regression Bug #4: Anchored URL hostname validation rejects spoofed query-param URLs and SoundCloud subdomains', async (t) => {
        assert.equal(typeof bot.safeGetHostname, 'function', 'safeGetHostname must be exported');
        assert.equal(bot.safeGetHostname('https://Music.Apple.com/us/song/1'), 'music.apple.com');
        assert.equal(bot.safeGetHostname('javascript:alert(1)'), '');
        assert.equal(bot.safeGetHostname('not a url'), '');

        const fakeCtx = { options: {} };
        const spoofedApple = 'https://evil.com/?q=https://music.apple.com/us/song/1';
        const spoofedSpotify = 'https://evil.com/?q=https://open.spotify.com/track/1';

        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, spoofedApple, QueryType.AUTO),
            false,
            'AppleMusicExtractor.validate must reject spoofed Apple query-param URL'
        );
        assert.equal(
            await AppleMusicExtractor.prototype.validate.call(fakeCtx, spoofedSpotify, QueryType.AUTO),
            false,
            'AppleMusicExtractor.validate must reject spoofed Spotify query-param URL'
        );
        assert.equal(
            await SpotifyExtractor.prototype.validate.call(fakeCtx, spoofedSpotify, QueryType.AUTO),
            false,
            'SpotifyExtractor.validate must reject spoofed Spotify query-param URL'
        );
        assert.equal(
            await SpotifyExtractor.prototype.validate.call(fakeCtx, spoofedApple, QueryType.AUTO),
            false,
            'SpotifyExtractor.validate must reject spoofed Apple query-param URL'
        );

        for (const scUrl of ['https://m.soundcloud.com/artist/song', 'https://on.soundcloud.com/abc']) {
            assert.equal(await SpotifyExtractor.prototype.validate.call(fakeCtx, scUrl, QueryType.AUTO), false);
            assert.equal(await AppleMusicExtractor.prototype.validate.call(fakeCtx, scUrl, QueryType.AUTO), false);
            assert.equal(await YoutubeExtractor.prototype.validate.call(fakeCtx, scUrl, QueryType.AUTO), false);
        }

        const guild = makeGuild('g-reg-bug4-stream');
        const queue = bot.player.nodes.create(guild);
        let searchCalls = 0;
        t.mock.method(bot.player, 'search', async () => {
            searchCalls += 1;
            return { tracks: [], isEmpty: () => true, hasPlaylist: () => false };
        });

        const spoofedTrack = makeTrack(bot.player, {
            title: 'Spoofed Track',
            url: spoofedSpotify,
            source: 'arbitrary',
            queryType: QueryType.ARBITRARY
        });
        const streamRes = await queue.onBeforeCreateStream(spoofedTrack, QueryType.ARBITRARY, queue);
        assert.equal(streamRes, null);
        assert.equal(searchCalls, 0, 'onBeforeCreateStream must not bridge spoofed URL hostnames');
    });

    test('Regression Bug #9: formatErrorMessage skips leading newlines and 2500-char titles stay < 2000 chars across playerError, !play, and !skip', async (t) => {
        assert.equal(bot.formatErrorMessage(new Error('\nActual error message')), 'Actual error message');
        assert.equal(bot.formatErrorMessage('\r\n  \n  Second line error\nstack'), 'Second line error');
        assert.equal(bot.formatErrorMessage('\n\n   '), 'Error desconocido');

        const hugeTitle = `LongSong_${'A'.repeat(2500)}`;
        const guild = makeGuild('g-reg-bug9');
        const vc = makeVoiceChannel('vc-reg-bug9');
        const tc = makeTextChannel('tc-reg-bug9');

        const queue = bot.player.nodes.create(guild, { metadata: { channel: tc } });
        const hugeTrack = makeTrack(bot.player, { title: hugeTitle });

        // 1. playerError with 2500-char track.title
        bot.player.events.emit('playerError', queue, new Error('\nStream failed'), hugeTrack);
        assert.equal(tc.sentMessages.length, 1);
        assert.ok(tc.sentMessages[0].length <= 1950, `playerError length ${tc.sentMessages[0].length} must be <= 1950`);
        assert.ok(tc.sentMessages[0].includes('Stream failed'));

        // 2. !play single track (starting & queued) and playlist with 2500-char titles
        queue.connect = async (channel) => {
            queue.dispatcher = makeFakeDispatcher(channel, { playerStatus: 'idle' });
            return queue;
        };
        let isPlaying = false;
        queue.node.isPlaying = () => isPlaying;
        queue.node.play = async () => {
            isPlaying = true;
            queue.__current = hugeTrack;
        };

        t.mock.method(bot.player, 'search', async () => ({
            tracks: [hugeTrack],
            isEmpty: () => false,
            hasPlaylist: () => false
        }));

        const playMsg1 = makeMessage({ content: '!play huge single', guild, voiceChannel: vc, textChannel: tc });
        await dispatchMessage(bot.client, playMsg1);
        assert.equal(playMsg1.edits.length, 1);
        assert.ok(playMsg1.edits[0].length <= 1950, `!play start length ${playMsg1.edits[0].length} must be <= 1950`);
        assert.ok(playMsg1.edits[0].includes('Reproduciendo ahora'));

        const playMsg2 = makeMessage({ content: '!play huge queued', guild, voiceChannel: vc, textChannel: tc });
        await dispatchMessage(bot.client, playMsg2);
        assert.equal(playMsg2.edits.length, 1);
        assert.ok(playMsg2.edits[0].length <= 1950, `!play queued length ${playMsg2.edits[0].length} must be <= 1950`);
        assert.ok(playMsg2.edits[0].includes('añadida a la cola'));

        const hugePlaylistTitle = `HugePlaylist_${'B'.repeat(2500)}`;
        t.mock.method(bot.player, 'search', async () => ({
            tracks: [hugeTrack, makeTrack(bot.player, { title: hugeTitle })],
            playlist: { title: hugePlaylistTitle },
            isEmpty: () => false,
            hasPlaylist: () => true
        }));

        const playMsgPl = makeMessage({ content: '!play huge playlist', guild, voiceChannel: vc, textChannel: tc });
        await dispatchMessage(bot.client, playMsgPl);
        assert.equal(playMsgPl.edits.length, 1);
        assert.ok(playMsgPl.edits[0].length <= 1950, `!play playlist length ${playMsgPl.edits[0].length} must be <= 1950`);
        assert.ok(playMsgPl.edits[0].includes('Playlist'));

        // 3. !skip with 2500-char currentTrack.title
        queue.node.skip = () => true;
        const skipMsg = makeMessage({ content: '!skip', guild, voiceChannel: vc, textChannel: tc });
        await dispatchMessage(bot.client, skipMsg);
        assert.equal(skipMsg.replies.length, 1);
        assert.ok(skipMsg.replies[0].length <= 1950, `!skip reply length ${skipMsg.replies[0].length} must be <= 1950`);
        assert.ok(skipMsg.replies[0].includes('Se saltó'));
    });

    test('Regression Bug #6: !stop mid-connect rejects wrong-VC, deletes queue, disconnects, and cancels both concurrent !play callers', async (t) => {
        const guild = makeGuild('g-reg-bug6-midconnect');
        const vcA = makeVoiceChannel('vc-A', [{ id: 'u1', user: { bot: false } }]);
        const vcB = makeVoiceChannel('vc-B', [{ id: 'u-wrong', user: { bot: false } }]);
        const tc = makeTextChannel('tc-reg-bug6');
        const user1 = makeUser('u1', 'User1#0001');
        const user2 = makeUser('u2', 'User2#0002');
        const wrongUser = makeUser('u-wrong', 'Wrong#0003');

        const track1 = makeTrack(bot.player, { title: 'Connect Track 1', requestedBy: user1 });
        const track2 = makeTrack(bot.player, { title: 'Connect Track 2', requestedBy: user2 });

        let searchCount = 0;
        let resolveSearch2Queued = null;
        const search2Done = new Promise((resolve) => {
            resolveSearch2Queued = resolve;
        });

        t.mock.method(bot.player, 'search', async (query) => {
            searchCount += 1;
            if (searchCount === 2) {
                setImmediate(resolveSearch2Queued);
            }
            return {
                tracks: [query.includes('one') ? track1 : track2],
                isEmpty: () => false,
                hasPlaylist: () => false
            };
        });

        let resolveConnectEntered = null;
        const connectEntered = new Promise((resolve) => {
            resolveConnectEntered = resolve;
        });
        let releaseConnect = null;
        const connectBarrier = new Promise((resolve) => {
            releaseConnect = resolve;
        });

        let playCalls = 0;
        const fakeDispatcher = makeFakeDispatcher(vcA);
        const origNodesCreate = bot.player.nodes.create.bind(bot.player.nodes);
        t.mock.method(bot.player.nodes, 'create', (g, opts) => {
            const queue = origNodesCreate(g, opts);
            if (!queue._testPatchedMidConnect) {
                queue._testPatchedMidConnect = true;
                queue.connect = async () => {
                    resolveConnectEntered();
                    await connectBarrier;
                    queue.dispatcher = fakeDispatcher;
                    return queue;
                };
                queue.node.play = async () => {
                    playCalls += 1;
                };
            }
            return queue;
        });

        const msg1 = makeMessage({ content: '!play song one', guild, voiceChannel: vcA, textChannel: tc, author: user1 });
        const msg2 = makeMessage({ content: '!play song two', guild, voiceChannel: vcA, textChannel: tc, author: user2 });

        const p1 = dispatchMessage(bot.client, msg1);
        await connectEntered;

        const p2 = dispatchMessage(bot.client, msg2);
        await search2Done;
        // Allow Call 2 to enqueue onto queue.tasksQueue
        await new Promise((r) => setImmediate(r));

        const activeQueue = bot.player.nodes.get(guild);
        assert.ok(activeQueue, 'Queue must exist during pending connect');
        assert.equal(activeQueue.channel, null, 'queue.channel is still null before connect resolves');
        assert.equal(activeQueue.__pendingVoiceChannelId, vcA.id, '__pendingVoiceChannelId must be set mid-connect');
        assert.ok(activeQueue.tasksQueue.size > 0, 'Call 2 must be waiting on tasksQueue');

        // Wrong-VC !stop must be rejected without deleting the queue
        const wrongStopMsg = makeMessage({ content: '!stop', guild, voiceChannel: vcB, textChannel: tc, author: wrongUser });
        await dispatchMessage(bot.client, wrongStopMsg);
        assert.equal(wrongStopMsg.replies.length, 1);
        assert.ok(
            wrongStopMsg.replies[0].includes('mismo canal de voz'),
            `Expected wrong-VC rejection, got: ${wrongStopMsg.replies[0]}`
        );
        assert.equal(activeQueue.deleted, false, 'Wrong-VC !stop must not delete pending queue');

        // Same-VC !stop must delete the queue
        const stopMsg = makeMessage({ content: '!stop', guild, voiceChannel: vcA, textChannel: tc, author: user1 });
        await dispatchMessage(bot.client, stopMsg);
        assert.deepEqual(stopMsg.replies, ['⏹️ Música detenida y cola limpiada.']);
        assert.equal(activeQueue.deleted, true, 'Same-VC !stop must delete queue mid-connect');

        releaseConnect();
        await Promise.all([p1, p2]);

        assert.equal(fakeDispatcher.disconnectCalls, 1, 'Late dispatcher from mid-connect must be disconnected');
        assert.equal(playCalls, 0, 'queue.node.play must not run after mid-connect !stop');
        assert.deepEqual(msg1.edits, ['⏹️ La solicitud fue cancelada.']);
        assert.deepEqual(msg2.edits, ['⏹️ La solicitud fue cancelada.']);
        assert.equal(bot.player.nodes.get(guild), null, 'Queue must remain deleted from nodes cache');
        assert.equal(activeQueue.deleted, true, 'Queue must remain marked deleted');
        assert.equal(bot.guildPlaylists.has(guild.id), false, 'guildPlaylists must not retain guild entry');
    });

    test('Regression Bug #6: !stop mid-play inside await queue.node.play() cancels Call 1 for single-track and playlist', async (t) => {
        const origNodesCreate = bot.player.nodes.create.bind(bot.player.nodes);

        // Case A: Single-track !play interrupted inside await queue.node.play()
        {
            const guild = makeGuild('g-reg-bug6-midplay-single');
            const vc = makeVoiceChannel('vc-midplay-1');
            const tc = makeTextChannel('tc-midplay-1');
            const user = makeUser('u-mp1', 'MP1#0001');
            const track = makeTrack(bot.player, { title: 'MidPlay Single', requestedBy: user });

            t.mock.method(bot.player, 'search', async () => ({
                tracks: [track],
                isEmpty: () => false,
                hasPlaylist: () => false
            }));

            let resolvePlayEntered = null;
            const playEntered = new Promise((resolve) => {
                resolvePlayEntered = resolve;
            });
            let releasePlay = null;
            const playBarrier = new Promise((resolve) => {
                releasePlay = resolve;
            });

            t.mock.method(bot.player.nodes, 'create', (g, opts) => {
                const queue = origNodesCreate(g, opts);
                if (!queue._testPatchedMidPlaySingle) {
                    queue._testPatchedMidPlaySingle = true;
                    queue.connect = async (channel) => {
                        queue.dispatcher = makeFakeDispatcher(channel);
                        return queue;
                    };
                    queue.node.play = async () => {
                        resolvePlayEntered();
                        await playBarrier;
                    };
                }
                return queue;
            });

            const playMsg = makeMessage({ content: '!play midplay single', guild, voiceChannel: vc, textChannel: tc, author: user });
            const pPlay = dispatchMessage(bot.client, playMsg);
            await playEntered;

            const stopMsg = makeMessage({ content: '!stop', guild, voiceChannel: vc, textChannel: tc, author: user });
            await dispatchMessage(bot.client, stopMsg);
            assert.deepEqual(stopMsg.replies, ['⏹️ Música detenida y cola limpiada.']);

            releasePlay();
            await pPlay;

            assert.deepEqual(playMsg.edits, ['⏹️ La solicitud fue cancelada.']);
            assert.equal(
                playMsg.edits.some((e) => e.includes('Reproduciendo ahora')),
                false,
                'Cancelled mid-play single track must not claim Reproduciendo ahora'
            );
        }

        // Case B: Playlist !play interrupted inside await queue.node.play()
        {
            const guild = makeGuild('g-reg-bug6-midplay-pl');
            const vc = makeVoiceChannel('vc-midplay-2');
            const tc = makeTextChannel('tc-midplay-2');
            const user = makeUser('u-mp2', 'MP2#0002');
            const tracks = [
                makeTrack(bot.player, { title: 'PL Track 1', requestedBy: user }),
                makeTrack(bot.player, { title: 'PL Track 2', requestedBy: user }),
                makeTrack(bot.player, { title: 'PL Track 3', requestedBy: user }),
                makeTrack(bot.player, { title: 'PL Track 4', requestedBy: user })
            ];

            t.mock.method(bot.player, 'search', async () => ({
                tracks,
                playlist: { title: 'MidPlay Playlist' },
                isEmpty: () => false,
                hasPlaylist: () => true
            }));

            let resolvePlayEntered = null;
            const playEntered = new Promise((resolve) => {
                resolvePlayEntered = resolve;
            });
            let releasePlay = null;
            const playBarrier = new Promise((resolve) => {
                releasePlay = resolve;
            });

            t.mock.method(bot.player.nodes, 'create', (g, opts) => {
                const queue = origNodesCreate(g, opts);
                if (!queue._testPatchedMidPlayPl) {
                    queue._testPatchedMidPlayPl = true;
                    queue.connect = async (channel) => {
                        queue.dispatcher = makeFakeDispatcher(channel);
                        return queue;
                    };
                    queue.node.play = async () => {
                        resolvePlayEntered();
                        await playBarrier;
                    };
                }
                return queue;
            });

            const playMsg = makeMessage({ content: '!play midplay playlist', guild, voiceChannel: vc, textChannel: tc, author: user });
            const pPlay = dispatchMessage(bot.client, playMsg);
            await playEntered;

            const stopMsg = makeMessage({ content: '!stop', guild, voiceChannel: vc, textChannel: tc, author: user });
            await dispatchMessage(bot.client, stopMsg);
            assert.deepEqual(stopMsg.replies, ['⏹️ Música detenida y cola limpiada.']);
            assert.equal(bot.guildPlaylists.has(guild.id), false, '!stop must clear guildPlaylists');

            releasePlay();
            await pPlay;

            assert.deepEqual(playMsg.edits, ['⏹️ La solicitud fue cancelada.']);
            assert.equal(
                playMsg.edits.some((e) => e.includes('Playlist')),
                false,
                'Cancelled mid-play playlist must not claim Playlist añadida'
            );
        }
    });

    // -----------------------------------------------------------------------
    // Fix #1: YouTube UND_ERR_HEADERS_OVERFLOW, Platform.shim.fetch, extractors error & /status
    // -----------------------------------------------------------------------
    test('Fix #1: Platform.shim.fetch handles >16KB headers and Request objects via undici.Agent(131072), package.json flags & /status extractors', async () => {
        const http = require('node:http');
        const pkg = require('../package.json');

        assert.equal(youtubeiJs.Platform.shim.fetch, bot.ytFetch, 'Platform.shim.fetch must be configured with ytFetch');
        assert.ok(pkg.scripts.start.includes('--max-http-header-size=65536'), 'scripts.start must include --max-http-header-size=65536');
        assert.equal(pkg.engines?.node, '>=22.22.2', 'package.json engines.node must be >=22.22.2');
        assert.ok(bot.player.extractors.listenerCount('error') >= 1, 'player.extractors must have an error listener');

        // Start a local HTTP server that returns >24KB of headers and echoes POST body
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                // ~24KB of headers (exceeds Node/Undici default 16KB limit)
                for (let i = 0; i < 30; i += 1) {
                    res.setHeader(`X-Large-Header-${i}`, 'a'.repeat(800));
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    method: req.method,
                    customHeader: req.headers['x-test-client'],
                    body: Buffer.concat(chunks).toString('utf8')
                }));
            });
        });

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();
        try {
            const reqObj = new Request(`http://127.0.0.1:${port}/youtubei/v1/player`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Test-Client': 'youtubei-test' },
                body: JSON.stringify({ videoId: 'dQw4w9WgXcQ' })
            });

            const res = await bot.ytFetch(reqObj);
            assert.equal(res.status, 200);
            const json = await res.json();
            assert.equal(json.method, 'POST');
            assert.equal(json.customHeader, 'youtubei-test');
            assert.equal(json.body, JSON.stringify({ videoId: 'dQw4w9WgXcQ' }));
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }

        // Verify /status exposes extractors and redacted lastDebug
        const statusServer = http.createServer(bot.app);
        await new Promise((resolve) => statusServer.listen(0, '127.0.0.1', resolve));
        const statusPort = statusServer.address().port;
        try {
            bot.client.emit('debug', 'Provided token: MTIzNDU2Nzg5.FAKE.SECRET_TOKEN_XYZ');
            const statusRes = await fetch(`http://127.0.0.1:${statusPort}/status`);
            assert.equal(statusRes.status, 200);
            const statusBody = await statusRes.json();
            assert.ok(Array.isArray(statusBody.extractors), '/status must expose extractors array');
            assert.ok(statusBody.lastDebug.includes('Provided token: [REDACTED]'), 'Provided token must be redacted in lastDebug');
            assert.equal(statusBody.lastDebug.includes('SECRET_TOKEN_XYZ'), false, 'Raw token must never appear in /status');
        } finally {
            await new Promise((resolve) => statusServer.close(resolve));
        }
    });

    // -----------------------------------------------------------------------
    // Fix #2: probeReadableStream & customCreateStream fallback chain
    // -----------------------------------------------------------------------
    test('Fix #2: probeReadableStream preserves first chunk and rejects on lazy 403 error, empty stream, or timeout', async () => {
        // Case A: valid stream preserves all bytes including first chunk
        const good = new PassThrough();
        const probePromise = bot.probeReadableStream(good, 2000);
        good.write(Buffer.from('HEADER_'));
        good.write(Buffer.from('AUDIO_BODY'));
        good.end();

        const verified = await probePromise;
        const collected = [];
        for await (const chunk of verified) {
            collected.push(chunk);
        }
        assert.equal(Buffer.concat(collected).toString('utf8'), 'HEADER_AUDIO_BODY');

        // Case B: lazy error before first chunk rejects
        const failing = new PassThrough();
        const failPromise = bot.probeReadableStream(failing, 2000);
        setImmediate(() => failing.destroy(new Error('HTTP 403 Forbidden')));
        await assert.rejects(failPromise, /403 Forbidden/);

        // Case C: empty stream rejects
        const empty = new PassThrough();
        const emptyPromise = bot.probeReadableStream(empty, 2000);
        empty.end();
        await assert.rejects(emptyPromise, /sin entregar/);

        // Case D: stalled stream times out cleanly without unhandled error
        const stalled = new PassThrough();
        await assert.rejects(bot.probeReadableStream(stalled, 40), /Timeout sondeando stream/);
    });

    test('Fix #2: customCreateStream follows exact fallback order with and without YOUTUBE_COOKIE', async () => {
        const track = { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' };

        const makeGoodStream = (label) => {
            const pt = new PassThrough();
            setImmediate(() => {
                pt.write(Buffer.from(`chunk-from-${label}`));
                pt.end();
            });
            return pt;
        };

        const makeLazy403Stream = () => {
            const pt = new PassThrough();
            setImmediate(() => pt.destroy(new Error('Lazy HTTP 403')));
            return pt;
        };

        // Case 1: With YOUTUBE_COOKIE, all engines fail until SABR (verifies full order)
        {
            const calls = [];
            class FakeYtdl {
                constructor(opts) {
                    this.opts = opts;
                }
                download(videoId) {
                    const mode = this.opts.cookie ? 'ytdl-auth' : 'ytdl-anon';
                    calls.push(`${mode}:${videoId}`);
                    return makeLazy403Stream();
                }
            }
            const fakeExt = {
                innertube: {
                    async download(videoId, opts) {
                        calls.push(`innertube-${opts.client}:${videoId}`);
                        return makeLazy403Stream();
                    }
                }
            };

            const stream = await bot.customCreateStream(track, fakeExt, {
                cookie: 'SID=abc123; HSID=xyz',
                Ytdl: FakeYtdl,
                createAdaptiveStreamMultiStep: async (_tube, videoId) => {
                    calls.push(`simple-adaptive:${videoId}`);
                    return makeLazy403Stream();
                },
                createSabrStream: async (_tube, videoId) => {
                    calls.push(`simple-sabr:${videoId}`);
                    return makeGoodStream('SABR');
                },
                probeTimeoutMs: 1000
            });

            assert.deepEqual(calls, [
                'ytdl-auth:dQw4w9WgXcQ',
                'innertube-VISIONOS:dQw4w9WgXcQ',
                'innertube-IOS:dQw4w9WgXcQ',
                'ytdl-anon:dQw4w9WgXcQ',
                'simple-adaptive:dQw4w9WgXcQ',
                'simple-sabr:dQw4w9WgXcQ'
            ]);

            const chunks = [];
            for await (const c of stream) chunks.push(c);
            assert.equal(Buffer.concat(chunks).toString('utf8'), 'chunk-from-SABR');
        }

        // Case 2: Without YOUTUBE_COOKIE, skips ytdl-auth and succeeds on IOS after VISIONOS 403
        {
            const calls = [];
            class FakeYtdl {
                constructor(opts) {
                    this.opts = opts;
                }
                download(videoId) {
                    calls.push(this.opts.cookie ? `ytdl-auth:${videoId}` : `ytdl-anon:${videoId}`);
                    return makeLazy403Stream();
                }
            }
            const fakeExt = {
                innertube: {
                    async download(videoId, opts) {
                        calls.push(`innertube-${opts.client}:${videoId}`);
                        if (opts.client === 'VISIONOS') return makeLazy403Stream();
                        return makeGoodStream('IOS');
                    }
                }
            };

            const stream = await bot.customCreateStream(track, fakeExt, {
                cookie: '',
                Ytdl: FakeYtdl,
                probeTimeoutMs: 1000
            });

            assert.deepEqual(calls, [
                'innertube-VISIONOS:dQw4w9WgXcQ',
                'innertube-IOS:dQw4w9WgXcQ'
            ]);

            const chunks = [];
            for await (const c of stream) chunks.push(c);
            assert.equal(Buffer.concat(chunks).toString('utf8'), 'chunk-from-IOS');
        }
    });

    // -----------------------------------------------------------------------
    // Fix #3: Autoplay LockupView + Video + exclude current videoId + deduplicate
    // -----------------------------------------------------------------------
    test('Fix #3: YoutubeExtractor.getRelatedTracks supports LockupView (VIDEO), Video, CompactVideo, excludes current ID and deduplicates', async () => {
        const ytExt = new YoutubeExtractor(bot.player.extractors, {});

        ytExt.innertube = {
            async getInfo() {
                return {
                    watch_next_feed: [
                        // Current videoId should be excluded
                        makeCompactVideoNode('currentVid0', 'Current Song', 'Artist', 180),
                        // LockupView VIDEO node
                        {
                            type: 'LockupView',
                            content_type: 'VIDEO',
                            content_id: 'lockupVid01',
                            metadata: {
                                title: { toString: () => 'Lockup Song' },
                                metadata: {
                                    metadata_rows: [
                                        { metadata_parts: [{ text: { toString: () => 'Lockup Artist' } }] }
                                    ]
                                }
                            },
                            duration: { text: '4:12', seconds: 252 },
                            content_image: {
                                image: [{ url: 'https://i.ytimg.com/vi/lockupVid01/hqdefault.jpg' }]
                            }
                        },
                        // Duplicate of lockupVid01 as CompactVideo -> must be deduplicated
                        makeCompactVideoNode('lockupVid01', 'Lockup Song Dup', 'Lockup Artist', 252),
                        // Non-video LockupView (PLAYLIST) -> must be ignored
                        {
                            type: 'LockupView',
                            content_type: 'PLAYLIST',
                            content_id: 'RDplaylist99',
                            metadata: { title: { toString: () => 'Mix Playlist' } }
                        },
                        // Video node (using .id)
                        {
                            type: 'Video',
                            id: 'videoNode02',
                            title: { toString: () => 'Video Node Song' },
                            author: { name: 'Video Node Artist' },
                            duration: { seconds: 195 },
                            thumbnails: [{ url: 'https://i.ytimg.com/vi/videoNode02/hqdefault.jpg' }],
                            is_live: false
                        }
                    ]
                };
            }
        };

        const currentTrack = makeTrack(bot.player, {
            url: 'https://www.youtube.com/watch?v=currentVid0'
        });

        const res = await ytExt.getRelatedTracks(currentTrack, { tracks: [] });
        assert.equal(res.tracks.length, 2, 'Should return exactly 2 unique video recommendations');
        assert.equal(res.tracks[0].url, 'https://www.youtube.com/watch?v=lockupVid01');
        assert.equal(res.tracks[0].title, 'Lockup Song');
        assert.equal(res.tracks[0].author, 'Lockup Artist');
        assert.equal(res.tracks[0].duration, '04:12');
        assert.equal(res.tracks[1].url, 'https://www.youtube.com/watch?v=videoNode02');
        assert.equal(res.tracks[1].title, 'Video Node Song');
    });

    // -----------------------------------------------------------------------
    // Fix #4: Spotify normalization, URIs, Artist top tracks, \u00A0 & YouTube /embed/
    // -----------------------------------------------------------------------
    test('Fix #4: normalizeSpotifyUrl, cleanQuery, safeExtractYoutubeId (/embed/), and Spotify artist/NBSP handling', async () => {
        const spotifyCases = [
            [
                'https://open.spotify.com/intl-es-419/track/4uLU6hMCjMI75M1A2tKUQC?si=1&context=spotify%3Aplaylist%3A1&nd=1&dlsi=abc&pi=xyz',
                'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'
            ],
            [
                'https://play.spotify.com/tracks/4uLU6hMCjMI75M1A2tKUQC?nd=1',
                'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'
            ],
            [
                'https://embed.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
                'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'
            ],
            [
                'https://open.spotify.com/user/spotify/playlist/37i9dQZF1DXcBWIGoYBM5M?si=999',
                'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
            ],
            [
                'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
                'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'
            ],
            [
                'spotify:user:someone:playlist:37i9dQZF1DXcBWIGoYBM5M',
                'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
            ]
        ];

        for (const [input, expected] of spotifyCases) {
            assert.equal(bot.normalizeSpotifyUrl(input), expected, `normalizeSpotifyUrl(${input})`);
            assert.equal(bot.cleanQuery(input), expected, `cleanQuery(${input})`);
            assert.equal(await SpotifyExtractor.prototype.validate.call({}, input, QueryType.AUTO), true);
            assert.equal(await YoutubeExtractor.prototype.validate.call({}, input, QueryType.AUTO), false);
        }

        // YouTube /embed/ normalization & ID extraction
        assert.equal(
            bot.cleanQuery('https://www.youtube.com/embed/dQw4w9WgXcQ?si=abc'),
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
        );
        assert.equal(
            bot.safeExtractYoutubeId('https://www.youtube.com/embed/dQw4w9WgXcQ?autoplay=1'),
            'dQw4w9WgXcQ'
        );

        // Spotify /artist/<id> returns Playlist with top tracks and sanitizes \u00A0
        const spExt = new SpotifyExtractor(bot.player.extractors, {});
        spExt._lib = {
            async getData(url) {
                assert.equal(url, 'https://open.spotify.com/artist/6XyY86QOPPrYVGvF9ch6wz');
                return {
                    id: '6XyY86QOPPrYVGvF9ch6wz',
                    name: 'Linkin\u00A0Park',
                    title: 'Linkin\u00A0Park',
                    coverArt: { sources: [{ url: 'https://i.scdn.co/image/artist-cover' }] },
                    trackList: [
                        {
                            title: 'In\u00A0The\u00A0End',
                            subtitle: 'Linkin\u00A0Park',
                            uid: '60a0Rd6pjrkxjPbaKzXjfq',
                            duration: 216880
                        },
                        {
                            title: 'Numb',
                            subtitle: 'Linkin\u00A0Park',
                            uri: 'spotify:track:2nLtzopw4rPReszdYBJU6h',
                            duration: 185586
                        }
                    ]
                };
            }
        };

        const artistRes = await spExt.handle(
            'https://open.spotify.com/intl-es-419/artist/6XyY86QOPPrYVGvF9ch6wz?si=abc&nd=1',
            { requestedBy: makeUser() }
        );
        assert.ok(artistRes.playlist, 'Artist URL must return a Playlist');
        assert.equal(artistRes.playlist.title, 'Linkin Park');
        assert.equal(artistRes.tracks.length, 2);
        assert.equal(artistRes.tracks[0].title, 'In The End');
        assert.equal(artistRes.tracks[0].author, 'Linkin Park');
        assert.equal(artistRes.tracks[0].url, 'https://open.spotify.com/track/60a0Rd6pjrkxjPbaKzXjfq');
        assert.equal(artistRes.tracks[1].url, 'https://open.spotify.com/track/2nLtzopw4rPReszdYBJU6h');
    });

    // -----------------------------------------------------------------------
    // Fix #5: Audio Bridge clean query & 3-candidate fallback
    // -----------------------------------------------------------------------
    test('Fix #5: buildBridgeQuery cleans query and onBeforeCreateStream/bridge retry up to 3 YouTube candidates', async (t) => {
        assert.equal(
            bot.buildBridgeQuery({ title: 'Numb', author: 'Linkin Park' }),
            'Linkin Park - Numb official audio'
        );
        assert.equal(
            bot.buildBridgeQuery({ title: 'Linkin Park - Numb', author: 'Linkin Park' }),
            'Linkin Park - Numb official audio'
        );
        assert.equal(
            bot.buildBridgeQuery({ title: 'Bohemian Rhapsody', author: 'Unknown Artist' }),
            'Bohemian Rhapsody official audio'
        );
        assert.equal(
            bot.buildBridgeQuery({ title: 'Song\u00A0Name', author: 'My\u00A0Artist' }),
            'My Artist - Song Name official audio'
        );

        // Test onBeforeCreateStream falling back from candidate 1 & 2 to candidate 3
        const guild = makeGuild('g-fix5-bridge');
        const queue = bot.player.nodes.create(guild);
        const ytId = YoutubeExtractor.identifier;
        const prevYtExt = bot.player.extractors.store.get(ytId);

        const cand1 = makeTrack(bot.player, { title: 'Cand 1', url: 'https://www.youtube.com/watch?v=cand1111111' });
        const cand2 = makeTrack(bot.player, { title: 'Cand 2', url: 'https://www.youtube.com/watch?v=cand2222222' });
        const cand3 = makeTrack(bot.player, { title: 'Cand 3', url: 'https://www.youtube.com/watch?v=cand3333333' });
        const triedUrls = [];

        const fakeYtExt = {
            identifier: ytId,
            async stream(tr) {
                triedUrls.push(tr.url);
                if (tr === cand1) throw new Error('403 on cand 1');
                if (tr === cand2) return null;
                return new PassThrough();
            }
        };

        bot.player.extractors.store.set(ytId, fakeYtExt);
        let capturedSearchQuery = null;
        t.mock.method(bot.player, 'search', async (q) => {
            capturedSearchQuery = q;
            return { tracks: [cand1, cand2, cand3], isEmpty: () => false, hasPlaylist: () => false };
        });

        try {
            const spTrack = makeTrack(bot.player, {
                title: 'Numb',
                author: 'Linkin Park',
                url: 'https://open.spotify.com/track/2nLtzopw4rPReszdYBJU6h',
                source: 'spotify',
                queryType: QueryType.SPOTIFY_SONG
            });
            const stream = await queue.onBeforeCreateStream(spTrack, QueryType.SPOTIFY_SONG, queue);
            assert.equal(capturedSearchQuery, 'Linkin Park - Numb official audio');
            assert.ok(stream instanceof PassThrough);
            assert.equal(triedUrls.length, 3);
            assert.equal(spTrack.bridgedTrack, cand3);
        } finally {
            if (prevYtExt) bot.player.extractors.store.set(ytId, prevYtExt);
            else bot.player.extractors.store.delete(ytId);
        }

        // Test YoutubeExtractor.prototype.bridge falling back to candidate 2
        const ytExt = new YoutubeExtractor(bot.player.extractors, {});
        ytExt.handle = async () => ytExt.createResponse(null, [cand1, cand2, cand3]);
        const bridgeTried = [];
        ytExt.stream = async (tr) => {
            bridgeTried.push(tr.url);
            if (tr === cand1) throw new Error('Stream unavailable');
            return new PassThrough();
        };

        const spTrack2 = makeTrack(bot.player, {
            title: 'In The End',
            author: 'Linkin Park',
            url: 'https://open.spotify.com/track/60a0Rd6pjrkxjPbaKzXjfq',
            source: 'spotify'
        });
        const bridgedStream = await ytExt.bridge(spTrack2);
        assert.ok(bridgedStream instanceof PassThrough);
        assert.equal(bridgeTried.length, 2);
        assert.equal(spTrack2.bridgedTrack, cand2);
    });

    // -----------------------------------------------------------------------
    // Fix #6: Edge cases (!play permissions null, !skip buffering/transitioning, startBot)
    // -----------------------------------------------------------------------
    test('Fix #6: !play handles null permissionsFor cleanly and !skip works during buffering/transitioning', async () => {
        // !play with null permissionsFor
        const guild = makeGuild('g-fix6-perms');
        const vcNullPerms = makeVoiceChannel('vc-null-perms');
        vcNullPerms.permissionsFor = () => null;
        const msgNullPerms = makeMessage({ content: '!play linkin park', guild, voiceChannel: vcNullPerms });
        await dispatchMessage(bot.client, msgNullPerms);
        assert.ok(
            msgNullPerms.replies[0].includes('No tengo permisos suficientes'),
            `Expected permissions error reply, got: ${msgNullPerms.replies[0]}`
        );

        // !skip during buffering state (isPlaying=false, currentTrack=null)
        const guildSkip = makeGuild('g-fix6-skip');
        const vcSkip = makeVoiceChannel('vc-skip');
        const queue = bot.player.nodes.create(guildSkip);
        queue.dispatcher = makeFakeDispatcher(vcSkip, { playerStatus: 'buffering' });
        queue.isPlaying = () => false;
        queue.node.isBuffering = () => true;
        let skipCalls = 0;
        queue.node.skip = () => {
            skipCalls += 1;
            return true;
        };

        const skipMsgBuffering = makeMessage({ content: '!skip', guild: guildSkip, voiceChannel: vcSkip });
        await dispatchMessage(bot.client, skipMsgBuffering);
        assert.equal(skipCalls, 1, '!skip must invoke queue.node.skip() during buffering');
        assert.ok(skipMsgBuffering.replies[0].includes('Se saltó'));

        // !skip during transitioning state
        queue.node.isBuffering = () => false;
        queue.isTransitioning = () => true;
        const skipMsgTransitioning = makeMessage({ content: '!skip', guild: guildSkip, voiceChannel: vcSkip });
        await dispatchMessage(bot.client, skipMsgTransitioning);
        assert.equal(skipCalls, 2, '!skip must invoke queue.node.skip() during transitioning');
    });

    test('Fix #6: startBot catches orphan rejection on timeout and stops retries on TokenInvalid/DisallowedIntents', async (t) => {
        const prevToken = process.env.DISCORD_TOKEN;
        process.env.DISCORD_TOKEN = 'fake-discord-token-for-test';
        t.mock.method(bot.client, 'isReady', () => false);
        t.mock.method(bot.client, 'destroy', async () => {});

        try {
            // Case A: TokenInvalid stops retry loop immediately
            let retryScheduled = 0;
            t.mock.method(bot.client, 'login', async () => {
                const err = new Error('An invalid token was provided.');
                err.code = 'TokenInvalid';
                throw err;
            });
            await bot.startBot(1, {
                scheduleRetry: () => {
                    retryScheduled += 1;
                }
            });
            assert.equal(retryScheduled, 0, 'TokenInvalid must not schedule retries');

            // Case B: DisallowedIntents stops retry loop immediately
            t.mock.method(bot.client, 'login', async () => {
                const err = new Error('Used disallowed intents');
                err.code = 'DisallowedIntents';
                throw err;
            });
            await bot.startBot(1, {
                scheduleRetry: () => {
                    retryScheduled += 1;
                }
            });
            assert.equal(retryScheduled, 0, 'DisallowedIntents must not schedule retries');

            // Case C: Timeout with delayed rejection of loginPromise does not cause unhandledRejection
            let orphanUnhandled = false;
            const onUnhandled = () => {
                orphanUnhandled = true;
            };
            process.once('unhandledRejection', onUnhandled);
            t.mock.method(global, 'fetch', async () => ({
                status: 200,
                headers: new Headers()
            }));
            t.mock.method(bot.client, 'login', () => new Promise((_, reject) => {
                setTimeout(() => reject(new Error('Late orphan rejection')), 35);
            }));

            await bot.startBot(1, {
                timeoutMs: 15,
                scheduleRetry: () => {
                    retryScheduled += 1;
                }
            });
            await new Promise((r) => setTimeout(r, 60));
            process.removeListener('unhandledRejection', onUnhandled);

            assert.equal(orphanUnhandled, false, 'Delayed login rejection after timeout must be caught');
            assert.equal(retryScheduled, 1, 'Transient timeout should schedule a retry');
        } finally {
            if (prevToken === undefined) delete process.env.DISCORD_TOKEN;
            else process.env.DISCORD_TOKEN = prevToken;
        }
    });
});
