import { createHash, randomUUID } from "node:crypto";
import { defaultSkillValidator } from "eve/experimental/extensions/custom-skills/policies";
import { defineTool } from "eve/tools";
import { z } from "zod";
import type { Caller } from "../lib/coding/access";
import { discordId, discordJson, requireDiscordMember } from "../lib/discord-access";
import { approvedRole } from "../lib/discord-approvals";
import { standingIdentity, standingSkillScope } from "../lib/discord-skills";
import { skillRepository } from "../lib/skill-repository";

const kind = z.enum(["me", "person", "subteam", "general"]);
const resolvedTarget = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("me") }),
    z.object({ kind: z.literal("person"), id: discordId }),
    z.object({ kind: z.literal("subteam"), id: discordId }),
    z.object({ kind: z.literal("general") }),
]);
const inputSchema = z.discriminatedUnion("action", [
    z.object({
        action: z.literal("read"),
        kind,
        query: z.string().trim().min(1).max(100).optional().describe("Exact Discord username, role name, or ID for a person or subteam."),
    }),
    z.object({
        action: z.literal("save"),
        target: resolvedTarget.describe("Use the exact target returned by read."),
        expectedVersion: z.number().int().positive().nullable().describe("Version returned by read, or null if this scope has no skill."),
        instructions: z.string().trim().min(1).max(1600)
            .refine(text => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text), "Use plain text without control characters.")
            .describe("Complete standing skill. Preserve unrelated instructions from the current version."),
    }),
]);

type Target = z.infer<typeof resolvedTarget>;
type Kind = z.infer<typeof kind>;
const name = "standing-instructions";
const description = "Standing instructions for this Discord audience.";
const account = z.object({ id: discordId, username: z.string(), bot: z.boolean().optional() });
const role = z.object({ id: discordId, name: z.string() });

async function authorize(caller: Caller | null, target: Kind) {
    const identity = standingIdentity(caller);
    if (!identity || caller?.attributes.ambient === "true" || caller?.attributes.scheduled_task === "true") {
        throw new Error("Standing skills can be managed only in a direct request to the bot on Discord.");
    }
    if (target === "me") return identity;
    const member = await requireDiscordMember(caller);
    if (await approvedRole(member.guildId, member.userId) !== "admin") {
        throw new Error("Only bot admins who are server members can manage another person’s, a subteam’s, or the general standing skill.");
    }
    return identity;
}

async function resolveTarget(guildId: string, kind: Kind, query: string | undefined, signal: AbortSignal): Promise<Target> {
    if (kind === "me" || kind === "general") return { kind };
    if (!query) throw new Error("Name the exact Discord user or subteam role.");
    const id = /^(?:<@(?:!|&)?(\d+)>|(\d+))$/.exec(query);
    const discordTargetId = id?.[1] ?? id?.[2];
    const exact = query.toLowerCase().replace(/^@/, "");
    if (kind === "subteam") {
        const roles = z.array(role).parse(await discordJson(`/guilds/${guildId}/roles`, signal));
        const matching = roles.filter(role => role.id !== guildId && (discordTargetId ? role.id === discordTargetId : role.name.toLowerCase() === exact));
        if (matching.length !== 1 || !matching[0]) throw new Error("Use the exact name or ID of a unique Discord subteam role.");
        return { kind, id: matching[0].id };
    }

    const member = z.object({ user: account });
    const matches = discordTargetId
        ? [member.parse(await discordJson(`/guilds/${guildId}/members/${discordTargetId}`, signal))]
        : z.array(member).parse(await discordJson(`/guilds/${guildId}/members/search?query=${encodeURIComponent(exact)}&limit=100`, signal));
    const user = matches.find(({ user }) => !user.bot && (discordTargetId ? user.id === discordTargetId : user.username === exact))?.user;
    if (!user) throw new Error("Use the exact Discord username or user ID of a server member.");
    return { kind, id: user.id };
}

function targetScope(identity: { guildId: string; userId: string }, target: Target) {
    if (target.kind === "me") return standingSkillScope(identity.guildId, "person", identity.userId);
    return standingSkillScope(identity.guildId, target.kind, "id" in target ? target.id : undefined);
}

export default defineTool({
    description: "Read or replace one standing skill that applies automatically on future Discord turns. Use 'me' for the requester's own preferences. Server-member bot admins can use 'person' for another member, 'subteam' for a Discord role, or 'general' for the server. Read before saving and use its exact target and version. Save only when the requester explicitly asks to make a persistent change.",
    inputSchema,
    approval: {
        async request({ session, toolInput }) {
            if (toolInput?.action !== "save") return "not-applicable";
            await authorize(session.auth.current, toolInput.target.kind);
            return "user-approval";
        },
        prompt({ input }) {
            if (input.action !== "save") return "Read standing instructions?";
            const { target, instructions } = input;
            const audience = "id" in target ? `${target.kind} (Discord ID ${target.id})`
                : target.kind === "me" ? "your Discord account" : "the configured Discord server";
            return `Save these standing instructions for ${audience}?\n\n${instructions}`;
        },
    },
    async execute(input, ctx) {
        const identity = await authorize(ctx.session.auth.current, input.action === "read" ? input.kind : input.target.kind);
        const target = input.action === "read"
            ? await resolveTarget(identity.guildId, input.kind, input.query, ctx.abortSignal) : input.target;
        const scope = targetScope(identity, target);
        const previous = await skillRepository.getHead(scope, name);
        if (input.action === "read") {
            const version = previous?.liveVersion ?? null;
            const [content] = previous && version ? await skillRepository.getVersions(scope, [{ id: previous.id, version }]) : [];
            if (version && !content) throw new Error("The current standing skill could not be read.");
            return { target, version, instructions: content?.markdown ?? null };
        }

        const markdown = input.instructions;
        const validation = await defaultSkillValidator({ action: "save", scope, name, description, instructions: markdown, applicationMode: "always" });
        if (validation.errors.length || validation.warnings.length) throw new Error([...validation.errors, ...validation.warnings].join(" "));
        const checksum = createHash("sha256").update(JSON.stringify({ name, description, markdown })).digest("hex");
        const { version } = await skillRepository.appendVersion(scope, {
            id: previous?.id ?? randomUUID(),
            name,
            expectedLatest: input.expectedVersion,
            idempotencyKey: `${ctx.session.id}:${ctx.callId}`,
            activate: true,
            version: {
                description, markdown, checksum, applicationMode: "always",
                validation: { ...validation, valid: true },
                savedBy: { principalId: ctx.session.auth.current?.principalId ?? null, label: `Discord user ${identity.userId}` },
            },
        });
        return { target, version: version.version, applies: "Starting with the next matching Discord turn." };
    },
});
