import { parseArgs } from "node:util";
import { createProvisionedEnrollmentToken } from "./agents.mjs";

function usage() {
  return "Usage: npm run agent:token -- --name <agent-name> [--expires-in <minutes>]";
}

try {
  const { values } = parseArgs({
    options: {
      name: { type: "string", short: "n" },
      "expires-in": { type: "string", short: "e", default: "1440" },
      help: { type: "boolean", short: "h" }
    }
  });
  if (values.help) {
    console.log(usage());
  } else {
    if (!values.name) throw new Error("--name is required.");
    console.log(createProvisionedEnrollmentToken({
      secret: process.env.SCOPE_AGENT_ENROLLMENT_SECRET,
      name: values.name,
      expiresInMinutes: values["expires-in"]
    }));
  }
} catch (error) {
  console.error(`${error.message}\n${usage()}`);
  process.exitCode = 1;
}
