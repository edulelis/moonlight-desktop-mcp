import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { applicationDataDirectory, legacyProjectDataDirectory } from "./paths.js";

// Serialize the entire read-modify-write for stores sharing a file in this process.
const pendingSaves = new Map();

export class ProfileStore {
  #closed = false;

  constructor(dataDirectory) {
    this.explicitDataDirectory = Boolean(dataDirectory || process.env.MOONLIGHT_MCP_DATA_DIR);
    this.dataDirectory = dataDirectory || applicationDataDirectory();
    this.profileFile = path.resolve(this.dataDirectory, "profiles.json");
    this.legacyProfileFile = this.explicitDataDirectory
      ? null
      : path.join(legacyProjectDataDirectory(), "profiles.json");
  }

  async readProfileFile(profileFile) {
    const raw = await fs.readFile(profileFile, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.profiles) ? parsed.profiles : [];
  }

  async readAll() {
    try {
      return await this.readProfileFile(this.profileFile);
    } catch (error) {
      if (error.code === "ENOENT" && this.legacyProfileFile && this.legacyProfileFile !== this.profileFile) {
        try {
          // Source-checkout versions stored profiles beside the project. Read
          // that file during the one-time path migration so existing paired
          // machines remain usable; a subsequent pairing save writes the new
          // OS-owned location with restrictive permissions.
          return await this.readProfileFile(this.legacyProfileFile);
        } catch (legacyError) {
          if (legacyError.code === "ENOENT") return [];
          throw new Error(`Could not read legacy Moonlight MCP profiles: ${legacyError.message}`);
        }
      }
      if (error.code === "ENOENT") return [];
      throw new Error(`Could not read local Moonlight MCP profiles: ${error.message}`);
    }
  }

  async save(profile) {
    if (this.#closed) throw new Error("The Moonlight profile store is shutting down.");
    const previous = pendingSaves.get(this.profileFile) ?? Promise.resolve();
    const replace = () => this.#replaceProfile(profile);
    // A failed save rejects its caller without poisoning subsequent writes.
    const pending = previous.then(replace, replace);
    pendingSaves.set(this.profileFile, pending);
    try {
      await pending;
    } finally {
      if (pendingSaves.get(this.profileFile) === pending) pendingSaves.delete(this.profileFile);
    }
  }

  async close() {
    this.#closed = true;
    await pendingSaves.get(this.profileFile);
  }

  async #replaceProfile(profile) {
    await fs.mkdir(this.dataDirectory, { recursive: true, mode: 0o700 });
    const profiles = (await this.readAll()).filter((candidate) => candidate.id !== profile.id);
    profiles.push(profile);

    // Never truncate the live identity file. Replace it only after a complete
    // private write on the same filesystem, even if the client disconnects.
    const temporary = `${this.profileFile}.${randomUUID()}.tmp`;
    const file = await fs.open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(`${JSON.stringify({ profiles }, null, 2)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.rename(temporary, this.profileFile);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  async find(id) {
    const profile = (await this.readAll()).find((candidate) => candidate.id === id);
    if (!profile) throw new Error(`No local Moonlight MCP profile named '${id}'.`);
    return profile;
  }
}
