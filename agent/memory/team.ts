import { redisMemory } from "@upstash/agentkit-eve/memory";
import { defineMemory } from "eve/memory";
import { memoryRecallQuery } from "../lib/memory-recall";
import { getRedis } from "../lib/redis";

const memory = redisMemory({ redis: getRedis(), topK: 5, rememberMessages: "all" });

export default defineMemory({
    description: "Shared team facts, players, score announcements, and recurring jokes. Current rankings must come from the live leaderboard tool.",
    provider: {
        ...memory,
        recall: {
            ...memory.recall,
            async "turn.started"(ctx) {
                const caller = ctx.session.auth.current;
                const discordQuery = caller?.attributes.memory_recall_query;
                const latestInput = ctx.turn.input.findLast(message => message.role === "user")?.content;
                const query = caller?.authenticator === "discord-interaction"
                    ? typeof discordQuery === "string" ? discordQuery : ""
                    : typeof latestInput === "string" ? latestInput : latestInput?.findLast(part => part.type === "text")?.text ?? "";
                const content = memoryRecallQuery(query);
                try {
                    // AgentKit derives its search from turn input. Supply a search-only copy of the context.
                    return await memory.recall["turn.started"]({
                        ...ctx,
                        messages: [],
                        turn: { ...ctx.turn, input: content ? [{ role: "user", content }] : [] },
                    });
                } catch {
                    ctx.abortSignal.throwIfAborted();
                    console.warn("[memory/team] Recall failed; continuing without new team memories.");
                    return null;
                }
            },
        },
    },
    scope(ctx) {
        const caller = ctx.session.auth.current;
        const guildId = caller?.attributes.guild_id ?? (caller?.authenticator === "discord-interaction" && caller.principalType === "user" ? caller.attributes.memory_guild_id : undefined);
        if (typeof guildId === "string" && guildId) return ["guild", guildId];
        // Verified member DMs use the guild above; other user contexts remain isolated.
        return caller?.principalType === "user" ? ["user", caller.principalId] : null;
    },
});
