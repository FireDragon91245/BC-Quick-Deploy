import * as vscode from "vscode";
import { UserCancelledError } from "./errors";

const PROVIDER_ID = "microsoft";
const ACCOUNTS_STATE_KEY = "bcQuickDeploy.tenantAccounts";
const SIGN_IN_DETAIL = "Sign in to deploy the AL app through the Business Central Automation API.";

export interface TenantAccount {
  id: string;
  label: string;
}

/**
 * Signs in to Business Central with VS Code's Microsoft authentication provider.
 *
 * VS Code remembers only one preferred account per extension, but every tenant can need a different
 * Microsoft account. The account chosen for a tenant is therefore stored here (keyed by tenant ID) and
 * passed explicitly to every session request. Targets that share a tenant share its account.
 */
export class AuthService implements vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly sessionSubscription: vscode.Disposable;

  /** Fires when a tenant's account changes or the Microsoft sessions change. */
  public readonly onDidChange = this.changeEmitter.event;

  public constructor(private readonly state: vscode.Memento) {
    this.sessionSubscription = vscode.authentication.onDidChangeSessions((event) => {
      if (event.provider.id === PROVIDER_ID) {
        this.changeEmitter.fire();
      }
    });
  }

  public dispose(): void {
    this.sessionSubscription.dispose();
    this.changeEmitter.dispose();
  }

  public getAccount(tenant: string): TenantAccount | undefined {
    return this.readAccounts()[tenantKey(tenant)];
  }

  /** Returns a token for the tenant's account, signing in or asking for an account when needed. */
  public async getAccessToken(
    tenant: string,
    clientId: string,
    cancellationToken: vscode.CancellationToken
  ): Promise<string> {
    const account = await this.findStoredAccount(tenant);
    if (account) {
      const session = await this.requestSession(
        tenant,
        clientId,
        { account, createIfNone: { detail: SIGN_IN_DETAIL } },
        cancellationToken
      );
      return session.accessToken;
    }

    const session = await this.chooseAccount(tenant, clientId, cancellationToken);
    return session.accessToken;
  }

  /** Returns a token without any user interaction, or `undefined` when that is not possible. */
  public async getAccessTokenSilently(tenant: string, clientId: string): Promise<string | undefined> {
    const account = await this.findStoredAccount(tenant);
    if (!account) {
      return undefined;
    }
    try {
      const session = await vscode.authentication.getSession(PROVIDER_ID, scopes(tenant, clientId), {
        account,
        silent: true
      });
      return session?.accessToken;
    } catch {
      return undefined;
    }
  }

  /** Lets the user pick (or add) the Microsoft account used for a tenant. */
  public async selectAccount(
    tenant: string,
    clientId: string,
    cancellationToken?: vscode.CancellationToken
  ): Promise<TenantAccount> {
    const session = await this.chooseAccount(
      tenant,
      clientId,
      cancellationToken ?? new vscode.CancellationTokenSource().token
    );
    return { id: session.account.id, label: session.account.label };
  }

  private async chooseAccount(
    tenant: string,
    clientId: string,
    cancellationToken: vscode.CancellationToken
  ): Promise<vscode.AuthenticationSession> {
    const accounts = await vscode.authentication.getAccounts(PROVIDER_ID);
    if (accounts.length === 0) {
      return this.requestSession(
        tenant,
        clientId,
        { createIfNone: { detail: SIGN_IN_DETAIL }, clearSessionPreference: true },
        cancellationToken
      );
    }

    const current = this.getAccount(tenant);
    type AccountItem = vscode.QuickPickItem & { account?: vscode.AuthenticationSessionAccountInformation };
    const items: AccountItem[] = [
      ...accounts.map((account) => ({
        label: `$(account) ${account.label}`,
        description: account.id === current?.id ? "current" : undefined,
        account
      })),
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      { label: "$(add) Sign in with another account…" }
    ];
    const selected = await vscode.window.showQuickPick(
      items,
      {
        title: `Microsoft account for tenant ${tenant}`,
        placeHolder: "Every deploy target of this tenant uses the selected account"
      },
      cancellationToken
    );
    if (!selected) {
      throw new UserCancelledError("Microsoft account selection was cancelled.");
    }

    return selected.account
      ? this.requestSession(
          tenant,
          clientId,
          { account: selected.account, createIfNone: { detail: SIGN_IN_DETAIL } },
          cancellationToken
        )
      : this.requestSession(
          tenant,
          clientId,
          { forceNewSession: { detail: SIGN_IN_DETAIL }, clearSessionPreference: true },
          cancellationToken
        );
  }

  private async requestSession(
    tenant: string,
    clientId: string,
    options: vscode.AuthenticationGetSessionOptions,
    cancellationToken: vscode.CancellationToken
  ): Promise<vscode.AuthenticationSession> {
    let session: vscode.AuthenticationSession | undefined;
    try {
      session = await waitForAuthentication(
        vscode.authentication.getSession(PROVIDER_ID, scopes(tenant, clientId), options),
        cancellationToken
      );
    } catch (error) {
      if (error instanceof vscode.CancellationError) {
        throw new UserCancelledError("Microsoft sign-in was cancelled.");
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("AADSTS50011") || message.toLocaleLowerCase().includes("redirect")) {
        throw new Error(
          "Microsoft sign-in rejected the callback URI. Register both fixed redirects in the Entra app: " +
            `"https://vscode.dev/redirect" and ` +
            `"ms-appx-web://Microsoft.AAD.BrokerPlugin/${clientId}".`
        );
      }
      throw error;
    }
    if (!session) {
      throw new UserCancelledError("Microsoft sign-in was cancelled.");
    }

    await this.storeAccount(tenant, { id: session.account.id, label: session.account.label });
    return session;
  }

  private async findStoredAccount(
    tenant: string
  ): Promise<vscode.AuthenticationSessionAccountInformation | undefined> {
    const stored = this.getAccount(tenant);
    if (!stored) {
      return undefined;
    }
    const accounts = await vscode.authentication.getAccounts(PROVIDER_ID);
    return accounts.find((account) => account.id === stored.id);
  }

  private async storeAccount(tenant: string, account: TenantAccount): Promise<void> {
    const accounts = this.readAccounts();
    const key = tenantKey(tenant);
    const previous = accounts[key];
    if (previous?.id === account.id && previous.label === account.label) {
      return;
    }
    accounts[key] = account;
    await this.state.update(ACCOUNTS_STATE_KEY, accounts);
    this.changeEmitter.fire();
  }

  private readAccounts(): Record<string, TenantAccount> {
    return { ...this.state.get<Record<string, TenantAccount>>(ACCOUNTS_STATE_KEY, {}) };
  }
}

function scopes(tenant: string, clientId: string): string[] {
  return [
    `VSCODE_CLIENT_ID:${clientId}`,
    `VSCODE_TENANT:${tenant}`,
    "https://api.businesscentral.dynamics.com/user_impersonation",
    "offline_access"
  ];
}

function tenantKey(tenant: string): string {
  return tenant.trim().toLocaleLowerCase();
}

function waitForAuthentication<T>(
  sessionRequest: Thenable<T>,
  cancellationToken: vscode.CancellationToken
): Promise<T> {
  if (cancellationToken.isCancellationRequested) {
    return Promise.reject(new UserCancelledError("Microsoft sign-in was cancelled."));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const resources: { cancellation?: vscode.Disposable } = {};
    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      resources.cancellation?.dispose();
      callback();
    };

    resources.cancellation = cancellationToken.onCancellationRequested(() => {
      finish(() => reject(new UserCancelledError("Microsoft sign-in was cancelled.")));
    });
    Promise.resolve(sessionRequest).then(
      (session) => finish(() => resolve(session)),
      (error: unknown) => finish(() => reject(error))
    );
  });
}
