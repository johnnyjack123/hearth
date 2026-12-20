/**
 * hearth skills for pi: `use_skill` loads the instructions of one of the
 * user's skills (instructions for kinds of tasks, set up in the web app).
 * The web chat names the skills in a note in front of the message; the
 * instructions themselves come only when the agent asks, so a long list of
 * skills costs little.
 *
 * Requests go to `http://llm.hearth/_skills`; the gateway adds the device
 * token, and the server answers with the skills of this computer's owner.
 *
 * The web chat loads this file with `-e` from the tools volume.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const ENDPOINT = "http://llm.hearth/_skills";

// The same text as the web chat's tool (apps/server/src/skills/tool.ts).
const DESCRIPTION =
  'Loads the instructions of one of the user\'s skills, listed in the "Hearth skills" note. ' +
  "Call it before you work on a request that fits a skill's description, then follow the instructions it returns.";

type Answer = { name: string; modelText: string } | { error: string };

export default function skills(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "use_skill",
    label: "Skill",
    description: DESCRIPTION,
    promptSnippet: "Load the instructions of one of the user's skills",
    parameters: Type.Object({
      name: Type.String({ minLength: 1, maxLength: 200, description: "The name of the skill, as in the skills note" }),
    }),
    async execute(_toolCallId, params, signal) {
      let response: Response;
      try {
        response = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: params.name }),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        throw new Error(`The hearth server is not reachable: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (response.headers.get("x-hearth-gateway")) {
        throw new Error((await response.text()).trim());
      }
      let answer: Answer;
      try {
        answer = (await response.json()) as Answer;
      } catch {
        throw new Error(`The hearth server answered with HTTP ${response.status} and no result.`);
      }
      if ("error" in answer) {
        throw new Error(answer.error);
      }
      return { content: [{ type: "text", text: answer.modelText }], details: { name: answer.name } };
    },
  });
}
