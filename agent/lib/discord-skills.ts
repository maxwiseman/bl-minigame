import type { SkillScopeResolver, SkillScope } from "eve/experimental/extensions/custom-skills";
import { discordIdentity } from "./discord-access";
import type { Caller } from "./coding/access";

// Stable Discord IDs let personal skills follow someone between server chats and verified DMs.
// Existing channel authentication verifies DM membership before any skills can load.
export const discordSkillScopes: SkillScopeResolver = ctx => {
    const caller = ctx.session.auth.current;
    const identity = discordIdentity(caller);
    if (!identity) return [];
    const readOnly = caller?.attributes.ambient === "true" || caller?.attributes.scheduled_task === "true";
    const scopes: SkillScope[] = [{ name: "personal", key: `discord:${identity.guildId}:user:${identity.userId}`, label: "you", shared: false, readOnly }];
    const space = ctx.conversation?.space;
    if (space && space.type !== "direct" && caller?.attributes.guild_id === identity.guildId) {
        scopes.push({ name: "channel", key: `discord:${identity.guildId}:space:${space.id}`, label: "everyone in this Discord conversation", shared: true, loadPrefix: "channel", readOnly });
    }
    return scopes;
};

export function standingIdentity(caller: Caller | null | undefined) {
    const member = discordIdentity(caller);
    if (member) return { ...member, member: true };
    const guildId = process.env.DISCORD_GUILD_ID;
    const userId = caller?.attributes.user_id;
    if (caller?.authenticator === "discord-interaction" && caller.principalType === "user"
        && guildId && caller.attributes.bot_access_guild_id === guildId && typeof userId === "string" && /^\d+$/.test(userId)) {
        return { guildId, userId, member: false };
    }
    return null;
}

export function standingSkillScope(guildId: string, kind: "person" | "subteam" | "general", id: string = guildId): SkillScope {
    const name = kind === "subteam" ? `subteam-${id}` : kind;
    const label = kind === "person" ? "the current Discord user"
        : kind === "subteam" ? `Discord role ${id}` : "the configured Discord server";
    return { name, label, key: `discord:${guildId}:standing:${kind}:${id}`, loadPrefix: `standing-${name}`, shared: kind !== "person", readOnly: true };
}

export const standingSkillScopes: SkillScopeResolver = ({ session }) => {
    const caller = session.auth.current;
    const identity = standingIdentity(caller);
    if (!identity) return [];
    const { guildId, userId, member } = identity;
    const person = standingSkillScope(guildId, "person", userId);
    if (!member) return [person];
    const rawRoles = caller?.attributes.discord_role_ids;
    const roleIds = typeof rawRoles === "string" ? [...new Set(rawRoles.split(","))]
        .filter(id => id !== guildId && /^\d+$/.test(id)) : [];
    return [person, ...roleIds.map(id => standingSkillScope(guildId, "subteam", id)), standingSkillScope(guildId, "general")];
};
