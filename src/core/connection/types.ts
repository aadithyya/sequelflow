export type ConnectionPurpose = 'source' | 'target';

export type SslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full';

export interface ConnectionConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly sslMode: SslMode;
  readonly connectTimeoutMs?: number;
  readonly applicationName?: string;
}

export interface ConnectionProfile {
  readonly id: string;
  readonly name: string;
  readonly purpose: ConnectionPurpose;
  readonly config: ConnectionConfig;
  readonly createdAt: string;
}

export type TlsStatus = 'disabled' | 'enabled-verified' | 'enabled-unverified' | 'unknown';

export interface ConnectionTestResult {
  readonly serverVersion: string;
  readonly currentUser: string;
  readonly database: string;
  readonly isSuperuser: boolean;
  /** Kept for compatibility; true only when TLS was observed as active. */
  readonly sslInUse: boolean;
  readonly tlsStatus: TlsStatus;
}

export interface RedactedConnection extends ConnectionConfig {
  readonly id: string;
  readonly name: string;
  readonly purpose: ConnectionPurpose;
}

export function redactConnection(profile: ConnectionProfile): RedactedConnection {
  return {
    id: profile.id,
    name: profile.name,
    purpose: profile.purpose,
    ...profile.config,
  };
}
