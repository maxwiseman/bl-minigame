import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";
import { installCodeTooling } from "eve/extensions/code/sandbox";
import { codingNetworkPolicy } from "./lib/coding/native";

export const environment = VercelSandbox.environment({
    async prepare(sandbox) {
        await installCodeTooling(sandbox);
        const browser = await sandbox.run({
            command: "sudo npm install --global agent-browser@0.45.0 && agent-browser install --with-deps",
        });
        if (browser.exitCode !== 0) {
            throw new Error(`Could not install agent-browser and Chromium: ${browser.stderr || browser.stdout}`);
        }
    },
});

export default defineSandbox(() => environment.open({
    timeout: 20 * 60_000,
    resources: { vcpus: 2 },
    networkPolicy: codingNetworkPolicy(),
}));
