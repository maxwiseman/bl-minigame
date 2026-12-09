import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { setChannelListening } from "./ambient/channels";
import { CodingAccessError, manageCodingAccess, repository } from "./coding/access";
import { approveDiscordUser } from "./discord-approvals";

const id = z.string().regex(/^\d+$/);
const user = z.object({ id, bot: z.boolean().optional() });
const option = z.object({ name: z.string(), value: z.unknown().optional() });
const interactionSchema = z.object({
    application_id: id,
    token: z.string().regex(/^[\w.-]+$/),
    guild_id: id.optional(),
    channel: z.object({ id, type: z.number() }).optional(),
    app_permissions: id.optional(),
    member: z.object({ user, permissions: id.optional() }).optional(),
    user: user.optional(),
    data: z.object({ name: z.string(), options: z.array(option.extend({ options: z.array(option).optional() })).default([]) }),
});

type Interaction = z.infer<typeof interactionSchema>;
const MANAGE_SERVER = BigInt(32);
const ADMINISTRATOR = BigInt(8);
const VIEW_AND_READ_HISTORY = BigInt(1024) | BigInt(65536);

function commandAction(options: Interaction["data"]["options"]) {
    // Accept the previous subcommands until the new command definitions are registered.
    const action = options.find(option => option.name === "action");
    return action ? action.value : options[0]?.name;
}

async function changeRepositories(interaction: Interaction, guildId: string, actorId: string) {
    const options = interaction.data.options;
    const action = commandAction(options);
    if (action !== "add" && action !== "delete") return "Choose add or delete.";
    const repoOptions = options[0]?.options ?? options;
    const repo = repository.safeParse(repoOptions.find(item => item.name === "repo")?.value);
    if (!repo.success) return "Enter a GitHub repository in owner/repo format.";
    const adding = action === "add";
    try {
        const result = await manageCodingAccess({ action: adding ? "add_repository" : "delete_repository", repository: repo.data }, {
            authenticator: "discord-interaction", principalType: "user", attributes: { guild_id: guildId, user_id: actorId },
        });
        if ("updated" in result && !result.updated) {
            return adding ? `\`${repo.data}\` is already enabled.` : `\`${repo.data}\` is already absent.`;
        }
        return adding
            ? `Enabled \`${repo.data}\` in the bot. Its GitHub App installation must also include this repository.`
            : `Removed \`${repo.data}\` and its repo-specific coding grants from the bot.`;
    } catch (error) {
        if (error instanceof CodingAccessError) return error.message;
        throw error;
    }
}

async function changeChannelListening(interaction: Interaction) {
    const permissions = BigInt(interaction.member?.permissions ?? "0");
    if (!(permissions & (MANAGE_SERVER | ADMINISTRATOR))) return "You need Manage Server to change active listening.";
    const channel = interaction.channel;
    if (!channel || ![0, 5, 10, 11, 12].includes(channel.type)) return "Run this command in a server text channel, announcement channel, or thread.";
    const action = commandAction(interaction.data.options);
    if (action !== "enable" && action !== "disable") return "Choose enable or disable.";
    const enabled = action === "enable";
    const botPermissions = BigInt(interaction.app_permissions ?? "0");
    if (enabled && !(botPermissions & ADMINISTRATOR) && (botPermissions & VIEW_AND_READ_HISTORY) !== VIEW_AND_READ_HISTORY) {
        return "Give the bot View Channel and Read Message History here before enabling active listening.";
    }
    await setChannelListening(channel.id, enabled);
    return `Active listening and nightly review are now ${enabled ? "enabled" : "disabled"} in <#${channel.id}>.`;
}

function validDiscordSignature(request: Request, body: string) {
    const key = process.env.DISCORD_PUBLIC_KEY ?? "";
    const signature = request.headers.get("x-signature-ed25519") ?? "";
    const timestamp = request.headers.get("x-signature-timestamp") ?? "";
    if (!/^[\da-f]{64}$/i.test(key) || !/^[\da-f]{128}$/i.test(signature)
        || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
    const publicKey = createPublicKey({ key: Buffer.from(`302a300506032b6570032100${key}`, "hex"), format: "der", type: "spki" });
    return verify(null, Buffer.from(timestamp + body), publicKey, Buffer.from(signature, "hex"));
}

function privateReply(content: string) {
    return Response.json({ type: 4, data: { flags: 64, content, allowed_mentions: { parse: [] } } });
}

/** Acknowledge the signed command immediately, then do Discord and Redis I/O outside the interaction deadline. */
export async function handleAccessInteraction(request: Request, waitUntil: (task: Promise<unknown>) => void, next: () => Promise<Response>) {
    const body = await request.clone().text();
    const envelope = z.object({ type: z.literal(2), data: z.object({ name: z.string() }) })
        .safeParse(await new Response(body).json().catch(() => null));
    if (!envelope.success) return next();
    if (envelope.data.data.name === "ask") {
        const response = await next();
        const acknowledgment = await response.clone().json().catch(() => null);
        return acknowledgment?.type === 4 && acknowledgment.data?.content === "Command ignored."
            ? privateReply("I couldn't start that request. If you're outside the server, ask a bot admin to approve your Discord username. If you already have access, try again shortly.")
            : response;
    }
    const command = envelope.data.data.name;
    if (command !== "approve-user" && command !== "repos" && command !== "listen") return next();

    if (!validDiscordSignature(request, body)) return new Response("unauthorized", { status: 401 });
    const parsed = interactionSchema.safeParse(JSON.parse(body));
    if (!parsed.success) return privateReply("Invalid command request.");
    const interaction = parsed.data;
    const guildId = process.env.DISCORD_GUILD_ID;
    const actor = interaction.guild_id ? interaction.member?.user : interaction.user;
    if (command !== "approve-user" && (!guildId || interaction.guild_id !== guildId || !actor || actor.bot)) {
        return privateReply("Run this command in the configured server.");
    }
    if (!guildId || (interaction.guild_id && interaction.guild_id !== guildId) || !actor || actor.bot) {
        return privateReply("Run this command in the configured server or in a DM.");
    }
    const target = interaction.data.options.find(option => option.name === "username")?.value;
    const role = interaction.data.options.find(option => option.name === "role")?.value ?? "member";
    const approval = typeof target === "string" && (role === "member" || role === "admin") ? { target, role } as const : null;
    if (command === "approve-user" && !approval) return privateReply("Enter a Discord username or user ID and choose Member or Admin.");

    waitUntil((async () => {
        let content: string;
        try {
            if (command === "repos") content = await changeRepositories(interaction, guildId, actor.id);
            else if (command === "listen") content = await changeChannelListening(interaction);
            else content = await approveDiscordUser(guildId, actor.id, approval!.target, approval!.role);
        } catch {
            content = command === "approve-user"
                ? "I couldn't finish the approval. Check the username or user ID and try again."
                : "I couldn't update the bot's settings. Try again shortly.";
        }
        try {
            const response = await fetch(`${process.env.DISCORD_API_URL ?? "https://discord.com/api/v10"}/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
                redirect: "error",
                signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) console.error("Discord settings response failed", response.status);
        } catch {
            console.error("Discord settings response failed");
        }
    })());
    return Response.json({ type: 5, data: { flags: 64 } });
}
