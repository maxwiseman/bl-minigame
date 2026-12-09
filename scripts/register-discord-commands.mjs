/**
 * Registers the bot's slash commands in the configured server and in private conversations.
 * Run once, and again after changing a command:
 *   npm run discord:commands
 * Needs DISCORD_BOT_TOKEN, DISCORD_APPLICATION_ID and DISCORD_GUILD_ID in .env.local (`vercel env pull` fetches them).
 */
const { DISCORD_BOT_TOKEN, DISCORD_APPLICATION_ID, DISCORD_GUILD_ID } = process.env;
if (!DISCORD_BOT_TOKEN || !DISCORD_APPLICATION_ID || !DISCORD_GUILD_ID) {
    console.error("Set DISCORD_BOT_TOKEN, DISCORD_APPLICATION_ID and DISCORD_GUILD_ID first");
    process.exit(1);
}

/* Handled by agent/channels/discord.ts */
const commands = [
    {
        name: "ask",
        description: "Ask the Big Liquid bot something",
        options: [
            // 3 = string
            { type: 3, name: "question", description: "What do you want to ask?", required: true, max_length: 500 },
        ],
    },
    {
        name: "approve-user",
        description: "Grant a Discord account access to the Big Liquid bot",
        options: [
            { type: 3, name: "username", description: "Exact Discord username or user ID", required: true, max_length: 32 },
            {
                type: 3, name: "role", description: "Bot role (defaults to Member)",
                choices: [{ name: "Member", value: "member" }, { name: "Admin", value: "admin" }],
            },
        ],
    },
];

const guildCommands = [
    {
        name: "repos",
        description: "Manage the bot's coding repositories",
        options: [
            {
                type: 3, name: "action", description: "Add or delete a coding repository", required: true,
                choices: [{ name: "Add", value: "add" }, { name: "Delete", value: "delete" }],
            },
            { type: 3, name: "repo", description: "GitHub owner/repo", required: true, max_length: 150 },
        ],
    },
    {
        name: "listen",
        description: "Manage active listening and nightly review in this channel",
        default_member_permissions: "32", // Manage Server
        options: [{
            type: 3, name: "action", description: "Enable or disable listening in this channel", required: true,
            choices: [{ name: "Enable", value: "enable" }, { name: "Disable", value: "disable" }],
        }],
    },
];

const applicationUrl = `https://discord.com/api/v10/applications/${DISCORD_APPLICATION_ID}`;
async function register(path, command) {
    // Discord upserts by name within the selected scope.
    const response = await fetch(`${applicationUrl}${path}`, {
        method: "POST",
        headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(command),
    });
    if (!response.ok) throw new Error(`Couldn't register /${command.name} at ${path} (${response.status}): ${await response.text()}`);
}

for (const command of commands) {
    await register(`/guilds/${DISCORD_GUILD_ID}/commands`, command);
    // Guild and user installs can use the bot DM. User installs can also use other private channels.
    await register("/commands", { ...command, integration_types: [0, 1], contexts: [1, 2] });
}
for (const command of guildCommands) await register(`/guilds/${DISCORD_GUILD_ID}/commands`, command);
console.log(`Registered ${[...commands, ...guildCommands].map((c) => `/${c.name}`).join(", ")}`);
