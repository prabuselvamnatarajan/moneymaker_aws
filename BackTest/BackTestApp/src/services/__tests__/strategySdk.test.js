// Runs the SDK's own tests from wherever the SDK is installed (the image
// copy in /app/strategy-sdk, or shared/strategy-sdk in the repo).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sdkDir } from "../strategyCompiler/sdkLocation.js";

await import(pathToFileURL(path.join(sdkDir(), "__tests__", "sdk.test.js")).href);
