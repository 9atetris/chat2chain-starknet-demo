import { runAutopayFromEnv } from "./flow.js";

runAutopayFromEnv().catch((error) => {
  console.error(error);
  process.exit(1);
});
