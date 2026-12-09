import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { approveDiscordUser } from "./discord-approvals";

const interactionSchema = z.object({
    application_id: z.string().regex(/^\d+$/),
    token: z.string().regex(/^[\w.-]+$/),
    guild_id: z.string().optional(),
    member: z.object({ user: z.object({ id: z.string().regex(/^\d+$/), bot: z.boolean().optional() }) }).optional(),
    user: z.object({ id: z.string().regex(/^\d+$/), bot: z.boolean().optional() }).optional(),
    data: z.object({ options: z.array(z.object({ name: z.string(), value: z.unknown() })).default([]) }),
});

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
    if (envelope.data.data.name !== "approve-user") return next();

    if (!validDiscordSignature(request, body)) return new Response("unauthorized", { status: 401 });
    const parsed = interactionSchema.safeParse(JSON.parse(body));
    if (!parsed.success) return privateReply("Invalid approval request.");
    const interaction = parsed.data;
    const guildId = process.env.DISCORD_GUILD_ID;
    const actor = interaction.guild_id ? interaction.member?.user : interaction.user;
    if (!guildId || (interaction.guild_id && interaction.guild_id !== guildId) || !actor || actor.bot) {
        return privateReply("Run this command in the configured server or in a DM.");
    }
    const target = interaction.data.options.find(option => option.name === "username")?.value;
    const role = interaction.data.options.find(option => option.name === "role")?.value ?? "member";
    if (typeof target !== "string" || (role !== "member" && role !== "admin")) return privateReply("Enter a Discord username or user ID and choose Member or Admin.");

    waitUntil((async () => {
        let content: string;
        try {
            content = await approveDiscordUser(guildId, actor.id, target, role);
        } catch {
            content = "I couldn't finish the approval. Check the username or user ID and try again.";
        }
        try {
            const response = await fetch(`${process.env.DISCORD_API_URL ?? "https://discord.com/api/v10"}/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
                redirect: "error",
                signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) console.error("Discord approval response failed", response.status);
        } catch {
            console.error("Discord approval response failed");
        }
    })());
    return Response.json({ type: 5, data: { flags: 64 } });
}
