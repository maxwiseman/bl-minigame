import customSkills from "eve/experimental/extensions/custom-skills";
import { discordSkillScopes, standingSkillScopes } from "../lib/discord-skills";
import { skillRepository } from "../lib/skill-repository";

export default customSkills({
    repository: skillRepository,
    scopes: async ctx => [...await discordSkillScopes(ctx), ...await standingSkillScopes(ctx)],
});
