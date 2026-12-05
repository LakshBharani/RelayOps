import { eveChannel } from "eve/channels/eve";
import { localDev } from "eve/channels/auth";
// Fail closed under `eve start`; this local research prototype exposes no production auth bypass.
export default eveChannel({ auth: [localDev()] });
