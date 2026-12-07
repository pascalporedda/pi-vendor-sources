export function getErrnoCode(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null && "code" in error) {
		return typeof error.code === "string" ? error.code : undefined;
	}
	return undefined;
}

export function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function getExecStderr(error: unknown): string {
	if (typeof error === "object" && error !== null && "stderr" in error) {
		if (typeof error.stderr === "string") {
			return error.stderr.trim();
		}
		if (Buffer.isBuffer(error.stderr)) {
			return error.stderr.toString("utf8").trim();
		}
	}
	return "";
}

export function getExecErrorDetail(error: unknown): string {
	const target = error instanceof Error && error.cause !== undefined ? error.cause : error;
	return getExecStderr(target) || getErrorMessage(target);
}
