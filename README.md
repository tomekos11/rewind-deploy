# Rewind Deploy

**Upload to your server over SFTP, FTP or FTPS. If something breaks, take it back with one click.**

Every file is copied to your computer *before* it changes on the server. No copy, no upload.

![Choosing Git changes to deploy](media/screenshots/git.png)

![Deploy history and server files](media/screenshots/history.png)

## Why another FTP extension

| What goes wrong elsewhere | What Rewind Deploy does |
|---|---|
| An upload stops halfway and leaves an empty or cut-off file | Uploads next to the original, checks the size, then swaps the files |
| You overwrite a change someone made on the server | Notices it, shows the files and asks |
| The password sits in `sftp.json` and ends up on the server | Keeps passwords in the system keychain and never uploads `.vscode` |
| You cannot tell whether the file was sent | The status bar always shows the result, and a failure stays visible |
| You uploaded the wrong thing | **Undo Last Deploy** brings the previous files back, and you can undo the undo |

## Start in a minute

1. Open the **Rewind Deploy** icon in the activity bar and click **Add Server**.
2. Log in and pick the folder on the server from a list.
3. Right-click a file and choose **Rewind Deploy → Upload**, or run **Deploy Git Changes**.

**Coming from the SFTP extension?** Open your project and accept the import. Servers and profiles are taken over, and passwords move to the keychain. Upload on save stays off until you turn it on yourself.

## What you can do

- **Deploy Git changes.** See what is new, changed and removed since the last deploy, uncheck what should wait, press Enter. This also covers files edited by AI agents, which upload on save can miss.
- **Upload on save**, if you want it for a test server.
- **Undo Last Deploy**, for one file or for hundreds.
- **Compare** a local file with the server, or with its version before any deploy.
- **Browse and download** files from the server.
- **Protect** a live server: `"protected": true` asks before every change.

## Settings

Servers are stored in `.vscode/rewind-deploy.json`. The file has no passwords.

```json
{
  "servers": [
    {
      "name": "production",
      "protocol": "sftp",
      "host": "example.com",
      "username": "jane",
      "remotePath": "/var/www/html",
      "auth": "key",
      "privateKeyPath": "~/.ssh/id_ed25519",
      "protected": true,
      "ignore": [".env", "node_modules/", "*.log"]
    }
  ]
}
```

Your editor suggests all options as you type. To deploy only a build folder, add `"localPath": "dist"`.

## Good to know

- Backups and history stay on your computer for 90 days (you can change this). The 20 newest deploys always stay. Uninstalling the extension may remove them.
- Undo covers files, not databases.
- Jump hosts and `~/.ssh/config` are not supported yet.
- Files over 200 MB are skipped, and the log says so.
- Plain FTP sends your password unencrypted. Use SFTP or FTPS if your hosting offers it.
- The extension connects only to your servers. There is no telemetry.

## Rewind Deploy Pro

A separate, paid add-on with a 14-day trial: [how to get it](#get-pro). The free version does not expire.

| | Free | Pro |
|---|---|---|
| SFTP, FTP, FTPS, any number of servers | ✓ | ✓ |
| Backup before every change, conflict warnings | ✓ | ✓ |
| Git deploy, upload on save, compare, browse | ✓ | ✓ |
| Undo the last deploy | ✓ | ✓ |
| Opens your site after a deploy and **rolls back by itself** if it broke | | ✓ |
| Rewind to **any** earlier deploy, restore a single file | | ✓ |
| Change report for your client | | ✓ |

## Get Pro

Sales have not started yet. Until then you can [download Pro and try it free for 14 days](https://tsdw.tomasz-slapinski.pl/en/extensions/rewind-deploy/). Install the free Rewind Deploy first.

## Help

Open an [issue](https://github.com/tomekos11/rewind-deploy/issues) or write to kontakt@tomasz-slapinski.pl. Do not include passwords or server addresses.

This repository has the source code of the free extension (MIT). Pro is a separate, closed-source add-on.
