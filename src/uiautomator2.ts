import { execFileSync } from "node:child_process";
import path from "node:path";
import { existsSync } from "node:fs";

import { trace, error } from "./logger";

const UIAUTOMATOR2_PORT = 6790;
const HTTP_TIMEOUT = 30000;
const UIAUTOMATOR2_SERVER_PACKAGE = "io.appium.uiautomator2.server";
const UIAUTOMATOR2_SERVER_TEST_PACKAGE = "io.appium.uiautomator2.server.test";

const getAdbPath = (): string => {
	const exeName = process.env.platform === "win32" ? "adb.exe" : "adb";
	if (process.env.ANDROID_HOME) {
		return path.join(process.env.ANDROID_HOME, "platform-tools", exeName);
	}

	if (process.platform === "win32" && process.env.LOCALAPPDATA) {
		const windowsAdbPath = path.join(process.env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", "adb.exe");
		if (existsSync(windowsAdbPath)) {
			return windowsAdbPath;
		}
	}

	if (process.platform === "darwin" && process.env.HOME) {
		const defaultAndroidSdk = path.join(process.env.HOME, "Library", "Android", "sdk", "platform-tools", "adb");
		if (existsSync(defaultAndroidSdk)) {
			return defaultAndroidSdk;
		}
	}

	return exeName;
};

interface UiAutomator2Session {
	sessionId: string;
	deviceId: string;
	localPort: number;
}

// Global session cache per device
const sessionCache: Map<string, UiAutomator2Session> = new Map();

export class UiAutomator2Server {
	private deviceId: string;
	private localPort: number;

	constructor(deviceId: string) {
		this.deviceId = deviceId;
		// Use different ports for different devices to avoid conflicts
		this.localPort = UIAUTOMATOR2_PORT + Math.abs(this.hashCode(deviceId) % 100);
	}

	private hashCode(str: string): number {
		let hash = 0;
		for (let i = 0; i < str.length; i++) {
			const char = str.charCodeAt(i);
			hash = ((hash << 5) - hash) + char;
			hash = hash & hash;
		}
		return hash;
	}

	private adb(...args: string[]): string {
		return execFileSync(getAdbPath(), ["-s", this.deviceId, ...args], {
			timeout: 30000,
			encoding: "utf8",
		});
	}

	private isServerInstalled(): boolean {
		try {
			const packages = this.adb("shell", "pm", "list", "packages");
			return packages.includes(UIAUTOMATOR2_SERVER_PACKAGE) &&
				packages.includes(UIAUTOMATOR2_SERVER_TEST_PACKAGE);
		} catch {
			return false;
		}
	}

	private isServerRunning(): boolean {
		try {
			const response = this.httpGetSync("/status");
			const status = JSON.parse(response);
			return status?.value?.ready === true;
		} catch {
			return false;
		}
	}

	private setupPortForward(): void {
		try {
			this.adb("forward", `tcp:${this.localPort}`, `tcp:${UIAUTOMATOR2_PORT}`);
		} catch (err: any) {
			trace(`Failed to setup port forward: ${err.message}`);
		}
	}

	private startServer(): void {
		// Start the instrumentation in background
		try {
			// Kill any existing instrumentation first
			this.adb("shell", "am", "force-stop", UIAUTOMATOR2_SERVER_PACKAGE);

			// Start instrumentation (this runs in background on device)
			execFileSync(getAdbPath(), [
				"-s", this.deviceId,
				"shell", "am", "instrument", "-w", "-e", "disableAnalytics", "true",
				`${UIAUTOMATOR2_SERVER_TEST_PACKAGE}/androidx.test.runner.AndroidJUnitRunner`
			], {
				timeout: 5000,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch {
			// Expected to timeout since instrumentation runs indefinitely
		}
	}

	private httpGetSync(urlPath: string): string {
		return this.httpRequestSync("GET", urlPath);
	}

	private httpPostSync(urlPath: string, body: object): string {
		return this.httpRequestSync("POST", urlPath, JSON.stringify(body));
	}

	private httpRequestSync(method: string, urlPath: string, body?: string): string {
		const url = `http://localhost:${this.localPort}${urlPath}`;
		// Use synchronous approach with child_process to avoid async complexity
		const script = `
			const http = require('http');
			const url = new URL('${url}');
			const options = {
				hostname: url.hostname,
				port: url.port,
				path: url.pathname,
				method: '${method}',
				timeout: ${HTTP_TIMEOUT},
				headers: ${body ? "{ 'Content-Type': 'application/json' }" : "{}"}
			};
			const req = http.request(options, (res) => {
				let data = '';
				res.on('data', chunk => data += chunk);
				res.on('end', () => process.stdout.write(data));
			});
			req.on('error', (e) => { process.stderr.write(e.message); process.exit(1); });
			req.on('timeout', () => { req.destroy(); process.stderr.write('timeout'); process.exit(1); });
			${body ? `req.write('${body.replace(/'/g, "\\'")}');` : ""}
			req.end();
		`;
		try {
			const result = execFileSync("node", ["-e", script], {
				encoding: "utf8",
				timeout: HTTP_TIMEOUT + 5000,
			});
			return result;
		} catch (err: any) {
			throw new Error(`HTTP ${method} failed: ${err.message}`);
		}
	}

	private getOrCreateSession(): string {
		const cached = sessionCache.get(this.deviceId);
		if (cached && cached.localPort === this.localPort) {
			// Verify session is still valid
			try {
				const response = this.httpGetSync("/status");
				const status = JSON.parse(response);
				if (status?.value?.ready) {
					return cached.sessionId;
				}
			} catch {
				// Session invalid, create new one
			}
		}

		// Create new session
		const response = this.httpPostSync("/session", { capabilities: {} });
		const result = JSON.parse(response);

		if (result?.sessionId) {
			sessionCache.set(this.deviceId, {
				sessionId: result.sessionId,
				deviceId: this.deviceId,
				localPort: this.localPort,
			});
			return result.sessionId;
		}

		throw new Error("Failed to create uiautomator2 session");
	}

	public async ensureRunning(): Promise<boolean> {
		if (!this.isServerInstalled()) {
			trace("UiAutomator2 server not installed");
			return false;
		}

		this.setupPortForward();

		if (this.isServerRunning()) {
			return true;
		}

		trace("Starting UiAutomator2 server...");
		this.startServer();

		// Wait for server to be ready
		for (let i = 0; i < 10; i++) {
			await new Promise(resolve => setTimeout(resolve, 500));
			if (this.isServerRunning()) {
				return true;
			}
		}

		error("UiAutomator2 server failed to start");
		return false;
	}

	public async getPageSource(): Promise<string> {
		// Try with existing session first, retry with new session if failed
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const sessionId = this.getOrCreateSession();
				const response = this.httpGetSync(`/session/${sessionId}/source`);
				const result = JSON.parse(response);

				if (result?.value && typeof result.value === "string") {
					return result.value;
				}

				// Invalid response, invalidate session and retry
				if (attempt === 0) {
					sessionCache.delete(this.deviceId);
					continue;
				}
			} catch (err: any) {
				// On first attempt, invalidate session and retry
				if (attempt === 0) {
					sessionCache.delete(this.deviceId);
					continue;
				}
				throw err;
			}
		}

		throw new Error("Failed to get page source from uiautomator2");
	}

}
