import { createCompute } from "./compute";
import { createComputeQueue } from "./computeQueue";

let compute: ReturnType<typeof createCompute> | undefined;

/**
 * `computeClient` for a page that cannot start a worker, such as the mobile
 * card frame. It runs the sandbox on the page's thread. The sandbox's time
 * limit keeps each job short.
 */
export const requestCompute = createComputeQueue((request) => {
  compute ??= createCompute();
  return compute(request);
});
