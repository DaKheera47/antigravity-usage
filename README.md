# Antigravity Usage for OpenChamber

OpenChamber doesn't include a built-in Antigravity quota card. This extension adds an **Antigravity** card to **Settings → Usage** (as well as Work Status, header limits, tray, and the `openchamber_usage` agent tool) by running the official Antigravity CLI (`agy usage --json`) instead of scraping local credential files.

The card displays the 5-hour and weekly quota windows and reset times for both Antigravity model groups (**Gemini** and **Claude & GPT**), and also contributes the Gemini sparkle logo for the `antigravity-acp` provider across OpenChamber.

## Install

1. Use OpenChamber 2.8.2 or later with the [Antigravity CLI](https://antigravity.google/cli) (`agy`) installed and signed in (`agy login`).
2. In **Settings → Extensions**, add `https://github.com/DaKheera47/antigravity-usage` or the path to your local checkout.
3. Approve the service / `agy` execution permission, then open **Settings → Usage**.
