import * as vscode from "vscode";
import { UserCancelledError } from "./errors";

export class AuthService {
  public async getAccessToken(
    tenant: string,
    cancellationToken: vscode.CancellationToken
  ): Promise<string> {
    const clientId = vscode.workspace.getConfiguration("bcQuickDeploy").get<string>("clientId")?.trim();
    if (!clientId) {
      throw new Error(
        'Set "bcQuickDeploy.clientId" to the Application (client) ID of an Entra public-client app before deploying.'
      );
    }

    try {
      const session = await waitForAuthentication(
        vscode.authentication.getSession(
          "microsoft",
          [
            `VSCODE_CLIENT_ID:${clientId}`,
            `VSCODE_TENANT:${tenant}`,
            "https://api.businesscentral.dynamics.com/user_impersonation",
            "offline_access"
          ],
          {
            createIfNone: {
              detail: "Sign in to deploy the AL app through the Business Central Automation API."
            }
          }
        ),
        cancellationToken
      );
      return session.accessToken;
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
  }
}

function waitForAuthentication(
  sessionRequest: Thenable<vscode.AuthenticationSession>,
  cancellationToken: vscode.CancellationToken
): Promise<vscode.AuthenticationSession> {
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
