export class UserCancelledError extends Error {
  public constructor(message = "Operation cancelled.") {
    super(message);
    this.name = "UserCancelledError";
  }
}

export class ConfirmedDeploymentError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConfirmedDeploymentError";
  }
}

export class IndeterminateDeploymentError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "IndeterminateDeploymentError";
  }
}
