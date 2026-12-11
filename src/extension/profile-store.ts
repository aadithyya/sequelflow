import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type { ConnectionPurpose, ConnectionProfile } from '../core/connection/types';

const STATE_KEY = 'sequelflow.profiles.v1';
const SECRET_PREFIX = 'sequelflow.profile.password.';

export class ProfileStore {
  constructor(private readonly context: vscode.ExtensionContext) {}

  list(): readonly ConnectionProfile[] {
    const raw = this.context.globalState.get<ConnectionProfile[]>(STATE_KEY, []);
    return raw.filter(isProfile).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): ConnectionProfile | undefined {
    return this.list().find((profile) => profile.id === id);
  }

  async save(
    input: Omit<ConnectionProfile, 'id' | 'createdAt'>,
    password: string,
  ): Promise<ConnectionProfile> {
    const profile: ConnectionProfile = {
      ...input,
      id: `profile_${randomUUID()}`,
      createdAt: new Date().toISOString(),
    };
    const profiles = [...this.list(), profile];
    await this.context.globalState.update(STATE_KEY, profiles);
    await this.context.secrets.store(`${SECRET_PREFIX}${profile.id}`, password);
    return profile;
  }

  async remove(id: string): Promise<void> {
    const profiles = this.list().filter((profile) => profile.id !== id);
    await this.context.globalState.update(STATE_KEY, profiles);
    await this.context.secrets.delete(`${SECRET_PREFIX}${id}`);
  }

  async password(id: string): Promise<string | undefined> {
    const value = await this.context.secrets.get(`${SECRET_PREFIX}${id}`);
    return value ?? undefined;
  }

  async setPassword(id: string, password: string): Promise<void> {
    await this.context.secrets.store(`${SECRET_PREFIX}${id}`, password);
  }
}

function isProfile(value: unknown): value is ConnectionProfile {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Record<string, unknown>;
  if (typeof profile.id !== 'string' || typeof profile.name !== 'string') return false;
  if (profile.purpose !== 'source' && profile.purpose !== 'target') return false;
  const config = profile.config;
  if (!config || typeof config !== 'object') return false;
  const c = config as Record<string, unknown>;
  return (
    typeof c.host === 'string' &&
    typeof c.port === 'number' &&
    typeof c.database === 'string' &&
    typeof c.user === 'string'
  );
}

export type { ConnectionPurpose };
