import { defaultNamespace } from "eve/memory";
import { getRedis } from "../redis";
import { ambientChannelIds } from "./goals";

function listeningKey() {
    const namespace = defaultNamespace({ appRoot: process.cwd(), node: "root", slot: "ambient-channels" });
    return `bl:ambient:${namespace}:${process.env.DISCORD_GUILD_ID}`;
}

export async function setChannelListening(channelId: string, enabled: boolean) {
    // Keep a disabled override even for channels that are still configured in the environment.
    await getRedis().hset(listeningKey(), { [channelId]: enabled ? "enabled" : "disabled" });
}

export async function isChannelListening(channelId: string) {
    const override = await getRedis().hget(listeningKey(), channelId);
    return override === "enabled" || (override !== "disabled" && ambientChannelIds().has(channelId));
}

export async function listeningChannels(store: Pick<ReturnType<typeof getRedis>, "hgetall">) {
    const channels = ambientChannelIds();
    const overrides = await store.hgetall<Record<string, string>>(listeningKey());
    for (const [channelId, state] of Object.entries(overrides ?? {})) {
        if (state === "enabled") channels.add(channelId);
        if (state === "disabled") channels.delete(channelId);
    }
    return channels;
}
