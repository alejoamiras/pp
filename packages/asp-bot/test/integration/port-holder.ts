// Claims a port for the bot's service under the run id it is given, prints it and exits, so the registry row names a
// holder that is gone: no other run picks the port, and the bot's own claim (`reapDeadHolder`) takes the row over.
import { claimPort } from "@pp/run-isolation/ports"

const holder = process.argv[2]
if (holder === undefined) throw new Error("usage: port-holder.ts <run id>")
process.stdout.write(String(await claimPort(holder, "asp-bot")))
