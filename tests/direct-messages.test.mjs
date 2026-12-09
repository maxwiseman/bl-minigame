import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { registerHooks } from "node:module";
import { after, beforeEach, test } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); }
    catch (error) {
        if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context);
        throw error;
    }
} });
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
process.env.UPSTASH_REDIS_REST_URL = "https://redis.invalid";
process.env.UPSTASH_REDIS_REST_TOKEN = "test-only";
const { default: discordChannel, onDiscordMessage, typeForGatewayMessage } = await import("../agent/channels/discord.ts");
const { handleAccessInteraction } = await import("../agent/lib/discord-approval-command.ts");
const { default: team } = await import("../agent/memory/team.ts");
const { default: project } = await import("../agent/memory/project.ts");
const { default: nicknameTool } = await import("../agent/tools/change_nickname.ts");

const message = {
    id: "300", channelId: "100", content: "What do you remember about our cameras?",
    author: { id: "400", username: "account.name", globalName: "Global Name", isBot: false },
    attachments: [], addressed: true, raw: {},
};
let requests, posts, status, member, hasApproval, actorRole;
const ctx = { discord: { applicationId: "500", post: async text => posts.push(text), startTyping: async () => {} } };
const scope = (memory, auth) => memory.scope({ session: { auth: { current: auth } } });

beforeEach(() => {
    requests = []; posts = []; status = 200; hasApproval = false; actorRole = null;
    member = { user: { id: "400" }, nick: "Max", roles: ["600"] };
    process.env.DISCORD_API_URL = "https://discord.invalid";
    process.env.DISCORD_BOT_TOKEN = "test-only";
    process.env.DISCORD_GUILD_ID = "200";
    globalThis.fetch = async (url, options) => {
        requests.push({ url: String(url), options });
        if (String(url).includes("/members/search?")) return Response.json([]);
        if (String(url).endsWith("/users/123456789012345678")) return Response.json({ id: "123456789012345678", username: "tester" });
        if (String(url).includes("/members/")) return Response.json(member, { status });
        if (String(url).endsWith("/roles")) return Response.json([{ id: "600", name: "Software", position: 1 }]);
        if (String(url).includes("/messages?")) return Response.json([]);
        if (String(url).startsWith("https://redis.invalid")) {
            const commands = JSON.parse(options.body);
            const result = ([command, ...args]) => {
                if (command === "hget") return { result: actorRole };
                if (command === "get" && args[0].endsWith(":policy")) return { result: { roles: ["600"], repositories: [], users: {} } };
                if (command === "eval" && args[2]?.endsWith(":policy")) return { result: 1 };
                if (command === "eval" && args.length === 7) return { result: args[5] ? args[6] : "pending" };
                return { result: command === "eval" ? Number(hasApproval) : "OK" };
            };
            return Response.json(String(url).endsWith("/pipeline") ? commands.map(result) : result(commands));
        }
        if (String(url).endsWith("/messages/@original")) return Response.json({});
        throw new Error(`Unexpected request: ${url}`);
    };
});
after(() => {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
});

test("verified DMs use server nickname, roles and exactly the server's two memory scopes", async () => {
    const dm = await onDiscordMessage(ctx, message);
    assert(dm);
    assert(requests.some(request => request.url === "https://discord.invalid/guilds/200/members/400"));
    assert.equal(dm.auth.attributes.memory_guild_id, "200");
    assert.equal(dm.auth.attributes.guild_id, undefined);
    assert(dm.context.some(line => line.includes("Speaker: Max") && line.includes("Software") && line.includes("400")));
    assert(dm.context.some(line => line.includes("verified member")));
    const server = await onDiscordMessage(ctx, { ...message, guildId: "200", raw: { member } });
    for (const memory of [team, project]) {
        assert.deepEqual(scope(memory, dm.auth), ["guild", "200"]);
        assert.deepEqual(scope(memory, dm.auth), scope(memory, server.auth));
    }
    assert.deepEqual(posts, []);
});

test("DMs start typing before membership checks, even when access is denied", async () => {
    status = 404;
    let typed = false;
    const discord = { ...ctx.discord, startTyping: async () => {
        assert.equal(requests.length, 0);
        typed = true;
    } };
    assert.equal(await onDiscordMessage({ discord }, message), null);
    assert(typed);
    assert.match(posts[0], /approve your Discord username/);
});

test("the wrapped Discord channel can replace a deferred slash-command reply", async (t) => {
    const edit = t.mock.method(globalThis, "fetch", async () =>
        Response.json({ id: "301", channel_id: "100" }));
    const state = { ...discordChannel.adapter.state, applicationId: "500", channelId: "100",
        conversationId: "300", interactionToken: "test-interaction", initialResponseSent: false };
    assert.equal(typeof discordChannel.adapter["content.completed"], "function");
    const callback = discordChannel.adapter.createAdapterContext({ state });
    await callback.discord.post("Hello from Eve");

    assert.equal(edit.mock.callCount(), 1);
    const [url, options] = edit.mock.calls[0].arguments;
    assert.equal(url, "https://discord.com/api/v10/webhooks/500/test-interaction/messages/@original");
    assert.equal(options.method, "PATCH");
    assert.equal(JSON.parse(options.body).content, "Hello from Eve");
});

test("slash-command sessions skip the extra typing signal", async () => {
    let typingCalls = 0;
    const discord = { startTyping: async () => { typingCalls++; } };
    await typeForGatewayMessage({}, { channel: { discord: { ...discord, interactionToken: "test-interaction" } } });
    assert.equal(typingCalls, 0);
    await typeForGatewayMessage({}, { channel: { discord } });
    assert.equal(typingCalls, 1);
});

test("team recall searches the current Discord message and tolerates search failures", async () => {
    const content = `camera timing ${"telemetry ".repeat(1100)}`;
    const dm = await onDiscordMessage(ctx, { ...message, content });
    const originalInput = [{ role: "user", content: `Roles and recent Discord history ${"history ".repeat(1100)}\n${content}` }];
    const recallContext = {
        session: { id: "session", auth: { current: dm.auth } },
        turn: { id: "turn", sequence: 1, input: originalInput },
        messages: [],
        operationId: "recall",
        memory: { slot: "team", scope: { key: "server" } },
        abortSignal: new AbortController().signal,
    };
    let searchQuery;
    globalThis.fetch = async (url, { body }) => {
        const commands = JSON.parse(body);
        const result = ([command, , filter]) => {
            switch (command.toLowerCase()) {
                case "set": return { result: "OK" };
                case "get": return { result: null };
                case "search.count": return { result: 0 };
                case "search.query":
                    searchQuery = JSON.parse(filter).text.$smart;
                    return { error: "A query can have at most 1024 terms" };
                default: throw new Error(`Unexpected Redis command: ${command}`);
            }
        };
        return Response.json(String(url).endsWith("/pipeline") ? commands.map(result) : result(commands));
    };

    assert.equal(await team.provider.recall["turn.started"](recallContext), null);
    assert.equal(searchQuery, `camera timing${" telemetry".repeat(30)}`);
    assert.equal(recallContext.turn.input[0].content, originalInput[0].content);
});

test("nonmembers are rejected before any agent history, cooldown or memory access", async () => {
    status = 404;
    assert.equal(await onDiscordMessage(ctx, message), null);
    assert.equal(requests.length, 2);
    assert.match(requests[1].options.body, /eval/i);
    assert.match(posts[0], /approve your Discord username/);
});

test("approved outside testers can chat with personal memory", async () => {
    status = 404;
    hasApproval = true;
    const dm = await onDiscordMessage(ctx, message);
    assert(dm);
    assert.equal(dm.auth.attributes.guild_id, undefined);
    assert.equal(dm.auth.attributes.memory_guild_id, undefined);
    assert.deepEqual(scope(team, dm.auth), ["user", dm.auth.principalId]);
    assert.equal(scope(project, dm.auth), null);
    assert(!requests.some(request => request.url.endsWith("/roles")));
});

async function slashCommand(data, actor, signed = true) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    process.env.DISCORD_PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
    const body = JSON.stringify({
        type: 2, data, application_id: "500", token: "test-interaction", ...actor,
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signed ? sign(null, Buffer.from(timestamp + body), privateKey).toString("hex") : "0".repeat(128);
    const request = new Request("https://agent.invalid/eve/v1/discord", {
        method: "POST", body, headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp },
    });
    const work = [];
    const response = await handleAccessInteraction(request, task => work.push(task), () => assert.fail("Unexpected delegation to Eve"));
    await Promise.all(work);
    return response;
}

function approvalCommand(options, signed = true) {
    return slashCommand({ name: "approve-user", options }, { user: { id: "400" } }, signed);
}

const managerInteraction = { guild_id: "200", member: { user: { id: "400" }, permissions: "32" } };

test("repo commands normalize one repo and use the coding manager policy", async () => {
    const command = value => ({ name: "repos", options: [{ name: "action", value }, { name: "repo", value: "SSTA/Ascent" }] });
    for (const [subcommand, action] of [["add", "add_repository"], ["delete", "delete_repository"]]) {
        await slashCommand(command(subcommand), managerInteraction);
        const mutation = requests.find(request => request.options.body?.includes("access-audit"));
        assert(mutation);
        assert(JSON.parse(mutation.options.body).flat().includes(JSON.stringify({ action, repository: "ssta/ascent" })));
        assert.match(JSON.parse(requests.at(-1).options.body).content, /ssta\/ascent/);
        requests.length = 0;
    }
    member.roles = [];
    await slashCommand(command("add"), managerInteraction);
    assert(!requests.some(request => request.options.body?.includes("access-audit")));
    assert.match(JSON.parse(requests.at(-1).options.body).content, /coding manager role/);
});

test("listening commands persist an override for the current channel with Manage Server", async () => {
    const channelInteraction = { ...managerInteraction, channel: { id: "100", type: 0 }, app_permissions: "66560" };
    const command = value => ({ name: "listen", options: [{ name: "action", value }] });
    assert.equal((await slashCommand(command("enable"), channelInteraction, false)).status, 401);
    assert.equal((await slashCommand(command("enable"), { ...channelInteraction, guild_id: "201" })).status, 200);
    assert.equal(requests.length, 0);
    for (const [subcommand, setting] of [["enable", "enabled"], ["disable", "disabled"]]) {
        const response = await slashCommand(command(subcommand), channelInteraction);
        assert.deepEqual(await response.json(), { type: 5, data: { flags: 64 } });
        const [verb, , field, value] = JSON.parse(requests[0].options.body).flat();
        assert.deepEqual([verb, field, value], ["hset", "100", setting]);
        assert.match(JSON.parse(requests.at(-1).options.body).content, new RegExp(`now ${setting}`));
        requests.length = 0;
    }
    await slashCommand(command("enable"), { ...channelInteraction, member: { ...channelInteraction.member, permissions: "0" } });
    assert.equal(requests.length, 1);
    assert.match(JSON.parse(requests[0].options.body).content, /need Manage Server/);
});

test("forged approval interactions never touch Redis", async () => {
    const response = await approvalCommand([{ name: "username", value: "tester" }], false);
    assert.equal(response.status, 401);
    assert.deepEqual(requests, []);
});

test("members cannot approve other users", async () => {
    actorRole = "member";
    const response = await approvalCommand([{ name: "username", value: "tester" }]);
    assert.deepEqual(await response.json(), { type: 5, data: { flags: 64 } });
    assert.doesNotMatch(requests[0].options.body, /eval/i);
    assert.match(JSON.parse(requests.at(-1).options.body).content, /Only bot admins/);
});

test("admins can preapprove a tester by username and grant Admin by verified ID", async () => {
    actorRole = "admin";
    await approvalCommand([{ name: "username", value: "@tester" }]);
    assert.match(JSON.parse(requests.at(-1).options.body).content, /Approved @tester as Member.*24 hours/);
    await approvalCommand([{ name: "username", value: "tester" }, { name: "role", value: "admin" }]);
    assert.match(JSON.parse(requests.at(-1).options.body).content, /enter the discord user id/i);
    await approvalCommand([{ name: "username", value: "123456789012345678" }, { name: "role", value: "admin" }]);
    assert.match(JSON.parse(requests.at(-1).options.body).content, /Approved @tester as admin/);
});

test("membership is checked again on every DM, including after a member leaves", async () => {
    assert(await onDiscordMessage(ctx, message));
    status = 404;
    assert.equal(await onDiscordMessage(ctx, { ...message, id: "301" }), null);
    assert.equal(requests.filter(request => request.url.includes("/members/")).length, 2);
});

test("lookup failures, malformed members and mismatched users never grant shared memory", async () => {
    for (const candidate of [
        { status: 403, member },
        { status: 429, member },
        { status: 500, member },
        { status: 200, member: {} },
        { status: 200, member: { ...member, user: { id: "someone-else" } } },
    ]) {
        status = candidate.status; member = candidate.member;
        assert.equal(await onDiscordMessage(ctx, message), null);
        assert.match(posts.at(-1), /couldn't verify/);
    }
    assert(!requests.some(request => request.url.startsWith("https://redis.invalid")));
});

test("missing server configuration does not fall back to sharing arbitrary memory", async () => {
    delete process.env.DISCORD_GUILD_ID;
    assert.equal(await onDiscordMessage(ctx, message), null);
    assert.equal(requests.length, 0);
});

test("members without server nicknames fall back to their global display name", async () => {
    member.nick = null;
    const dm = await onDiscordMessage(ctx, message);
    assert(dm.context.some(line => line.includes("Speaker: Global Name")));
});

test("shared-memory DMs still cannot change the bot's server nickname", async () => {
    const dm = await onDiscordMessage(ctx, message);
    const requestCount = requests.length;
    await assert.rejects(nicknameTool.execute({ nickname: "New name" }, {
        session: { auth: { current: dm.auth } }, abortSignal: new AbortController().signal,
    }), /only be changed/);
    assert.equal(requests.length, requestCount);
});
