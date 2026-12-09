import { redisDocuments } from "@upstash/agentkit-eve/memory";
import { documentRepository } from "eve/experimental/extensions/custom-skills/repository";
import { defaultNamespace } from "eve/memory";
import { getRedis } from "./redis";

export const skillRepository = documentRepository({
    backend: redisDocuments({ redis: getRedis() }),
    namespace: `${defaultNamespace({ appRoot: process.cwd(), node: "root", slot: "custom-skills" })}:${process.env.DISCORD_GUILD_ID}`,
});
