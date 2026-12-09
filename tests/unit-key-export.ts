// Unit checks for the selected-key export text. Pure functions; no server needed.
import {
  connectionKeysToCsv,
  connectionKeysToText,
  keysToCsv,
  keysToText,
} from "../src/web/lib/keyExport";

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) console.log(`  ok   ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${name}`, detail ?? "");
  }
}

const items = [
  { id: "a", name: "Laptop", key: "sk-live-laptop" },
  { id: "b", name: null, key: "sk-live-unnamed" },
  { id: "c", name: "Locked", key: "" },
];

const text = keysToText(items);
check("text keeps one line per decryptable key", text.split("\n").length === 2, text);
check("text prints name and key separated by a tab", text.split("\n")[0] === "Laptop\tsk-live-laptop", text);
check("text falls back to a placeholder name", text.split("\n")[1] === "Unnamed key\tsk-live-unnamed", text);
check("text drops keys that could not be decrypted", !text.includes("Locked"), text);

const csv = keysToCsv(items);
check("csv starts with a header row", csv.split("\n")[0] === "name,key", csv);
check("csv escapes commas and quotes", keysToCsv([{ id: "d", name: 'My "main", key', key: "sk-1" }]).includes('"My ""main"", key",sk-1'), csv);

const connections = [
  { id: "a", name: "Work laptop", provider: "groq", key: "gsk-work" },
  { id: "b", name: null, provider: "qoder", key: "qoder-pat" },
  { id: "c", name: "Sign-in only", provider: "claude", key: "" },
];
const connectionText = connectionKeysToText(connections);
check("connection text keeps provider on the line", connectionText.split("\n")[0] === "Work laptop\tgroq\tgsk-work", connectionText);
check("connection text falls back to the provider name", connectionText.split("\n")[1] === "qoder\tqoder\tqoder-pat", connectionText);
check("connection text drops connections without an API key", !connectionText.includes("Sign-in only"), connectionText);
check(
  "connection csv carries name, provider and key",
  connectionKeysToCsv(connections).split("\n")[0] === "name,provider,key" &&
    connectionKeysToCsv(connections).split("\n")[2] === "qoder,qoder,qoder-pat",
  connectionKeysToCsv(connections)
);

process.exit(failures ? 1 : 0);
