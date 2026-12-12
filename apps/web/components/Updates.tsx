"use client";
import { Button } from "@repo/ui/components/button";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { isDesktop, openExternal } from "../lib/desktop.ts";

type Release = { version: string; installable: boolean };
export function Updates() {
	const [version, setVersion] = useState("");
	const [available, setAvailable] = useState<Release | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	useEffect(() => {
		if (isDesktop()) void getVersion().then(setVersion, () => setVersion("unknown"));
	}, []);
	async function check() {
		setBusy(true);
		setAvailable(null);
		setMessage("Checking GitHub Releases…");
		try {
			const result = await invoke<Release | null>("check_release");
			setAvailable(result);
			setMessage(result ? `Octopus ${result.version} is available.` : "No newer stable release found.");
		} catch (error) {
			setMessage(String(error));
		} finally {
			setBusy(false);
		}
	}
	async function install(release: Release) {
		setBusy(true);
		setMessage("Downloading and verifying the update. Keep Octopus open.");
		try {
			await invoke("install_release", { version: release.version });
			setAvailable(null);
			setMessage("Update installed. Quit and reopen Octopus when your work is saved.");
		} catch (error) {
			setMessage(String(error));
		} finally {
			setBusy(false);
		}
	}
	return (
		<div className="space-y-4 text-sm">
			<div className="rounded-xl border p-4">
				<h3 className="font-semibold">Octopus {version}</h3>
				<p className="mt-1 text-xs text-muted-foreground">
					{isDesktop()
						? "Check for stable releases on GitHub. Updates are installed only when you choose."
						: "Open Octopus on desktop to check for updates."}
				</p>
				<div className="mt-4 flex flex-wrap gap-2">
					{isDesktop() && (
						<Button disabled={busy} size="sm" onClick={() => void check()}>
							Check for updates
						</Button>
					)}
					<Button
						variant="outline"
						size="sm"
						onClick={() =>
							void openExternal("https://github.com/toovinod/octopus/releases/latest").catch(() =>
								setMessage("Could not open GitHub Releases."),
							)
						}
					>
						Release notes and downloads
					</Button>
				</div>
			</div>
			<p role="status">{message}</p>
			{available &&
				(available.installable ? (
					<Button disabled={busy} onClick={() => void install(available)}>
						Install {available.version}
					</Button>
				) : (
					<p>Use the release downloads to update this build manually.</p>
				))}
		</div>
	);
}
