import { z } from "zod";
import { discordJson } from "./discord-access";
import { getRedis } from "./redis";

const usernamePattern = /^[a-z0-9_.]{2,32}$/;
const userIdPattern = /^\d{17,20}$/;
const discordAccount = z.object({ id: z.string().regex(userIdPattern), username: z.string(), bot: z.boolean().optional() });
export type BotRole = "member" | "admin";

function accessKey(guildId: string) {
    return `bl:discord:${guildId}:approved-users`;
}

function pendingKey(guildId: string, username: string) {
    return `bl:discord:${guildId}:pending-user:${username}`;
}

export async function approvedRole(guildId: string, userId: string): Promise<BotRole | null> {
    const role = await getRedis().hget(accessKey(guildId), userId);
    return role === "admin" || role === "member" ? role : null;
}

const claimAccess = `
local role = redis.call("HGET", KEYS[1], ARGV[1])
if not redis.call("GET", KEYS[2]) then
    if role == "admin" or role == "member" then return 1 end
    return 0
end
if role ~= "admin" then redis.call("HSET", KEYS[1], ARGV[1], "member") end
redis.call("DEL", KEYS[2])
return 1
`;

export async function hasBotAccess(guildId: string, user: { id: string; username: string }) {
    if (!usernamePattern.test(user.username)) return (await approvedRole(guildId, user.id)) !== null;
    return (await getRedis().eval(claimAccess, [accessKey(guildId), pendingKey(guildId, user.username)], [user.id])) === 1;
}

async function findAccount(guildId: string, target: string) {
    if (userIdPattern.test(target)) return discordAccount.parse(await discordJson(`/users/${target}`));
    const members = z.array(z.object({ user: discordAccount })).parse(
        await discordJson(`/guilds/${guildId}/members/search?query=${encodeURIComponent(target)}&limit=100`),
    );
    return members.find(({ user }) => user.username === target)?.user ?? null;
}

const grantAccess = `
if redis.call("HGET", KEYS[1], ARGV[1]) ~= "admin" then return false end
if ARGV[2] == "" then
    redis.call("SET", KEYS[2], "member", "EX", 86400)
    return "pending"
end
if ARGV[3] == "admin" then
    redis.call("HSET", KEYS[1], ARGV[2], "admin")
else
    redis.call("HSETNX", KEYS[1], ARGV[2], "member")
end
redis.call("DEL", KEYS[2])
return redis.call("HGET", KEYS[1], ARGV[2])
`;

export async function approveDiscordUser(guildId: string, actorId: string, target: string, role: BotRole) {
    const adminOnly = "Only bot admins can approve users.";
    if (await approvedRole(guildId, actorId) !== "admin") return adminOnly;
    const username = target.trim().toLowerCase().replace(/^@/, "");
    if (!usernamePattern.test(username) && !userIdPattern.test(username)) return "Enter an exact Discord username or user ID.";
    const account = await findAccount(guildId, username);
    if (!account && role === "admin") return "Enter the Discord user ID to grant Admin to someone outside the server.";
    if (account?.bot) return "Only Discord user accounts can be approved.";
    const granted = await getRedis().eval(grantAccess, [accessKey(guildId), pendingKey(guildId, account?.username ?? username)], [actorId, account?.id ?? "", role]);
    if (granted === "pending") return `Approved @${username} as Member. They have 24 hours to use the bot and claim access.`;
    return granted && account ? `Approved @${account.username} as ${granted}.` : adminOnly;
}
