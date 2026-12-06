# Microsoft Store MSIX build

The Windows desktop project can produce both the existing NSIS installer and a separate Microsoft Store MSIX package. The two distribution paths remain independent.

## Partner Center values required

Reserve the EdAll app name in Partner Center. Open the app's **Product identity** page and copy these three values exactly:

- Package/Identity Name
- Publisher
- Publisher display name

Do not guess these values. The package manifest must match the Product identity page or Microsoft Store certification can reject the package.

## Build the Store package

After this workflow change is merged into `main`:

1. Open **GitHub → Actions → Build EdAll Desktop Installer v2.6.5 → Run workflow**.
2. Select the `main` branch.
3. Set **confirm_build** to `true`.
4. Paste the three identity values into the matching MSIX inputs, and keep `EdAll` as the display name unless you reserved a different app name.
5. Run the workflow and download the artifact named `EdAll-Store-MSIX-v2.6.5`.

The workflow also accepts the same identity values from repository Actions variables named `MSIX_PACKAGE_IDENTITY`, `MSIX_PUBLISHER`, and `MSIX_PUBLISHER_DISPLAY_NAME`. The reserved app display name can be supplied as the dispatch input `msix_display_name` or repository variable `MSIX_DISPLAY_NAME`; it defaults to `EdAll`. Dispatch inputs take precedence over repository variables.

No private code-signing certificate is required for a package that will be submitted to Microsoft Store. Microsoft signs the approved Store package during publishing.

## Runtime behavior

The Store build detects Electron's `process.windowsStore` flag and does not launch the existing BITS/EXE self-updater. The Microsoft Store owns updates for its package. The current NSIS/EXE build continues using its existing updater.

The MSIX package currently targets Windows x64 and Windows 10 version 2004 (build 19041) or later. Its current package version is `2.6.5.0`.

## First-install caution

Keep the existing direct-download EdAll installation until the Store-installed copy has been tested. The app stores encrypted offline downloads and account-related data under Electron's `userData` directory. A first MSIX install may use a package-specific data location, so verify that the Store copy sees the expected downloads and sign-in state before removing the old installation. No data migration is claimed by this build configuration.
