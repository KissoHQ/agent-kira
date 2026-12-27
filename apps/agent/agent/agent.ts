import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

import { agentModel } from "./lib/model.ts";

export default defineAgent({
  // Chosen while the agent runs: eve keeps the options of a model that is not dynamic as they were
  // when it built the agent, and the image is built without the settings of the server.
  model: defineDynamic(() => agentModel(process.env)),
  // No tool of eve: the agent can neither run code, read files nor reach the web. Its only tools
  // are the ones of the requests, in tools/.
  defaultTools: false,
  experimental: {
    // eve deletes what it stored about a session when the session ends, once the message is
    // handled: the database of KIRA stays the only copy of the messages.
    workflow: { retention: 0 },
  },
});
