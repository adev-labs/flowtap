# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Report them privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Include the version, your operating system, and steps to reproduce.

You can expect a first answer within a week. Once a fix is released, the advisory is published with credit to the reporter, unless you prefer to stay anonymous.

## Scope

Of particular interest:

- a workflow, collection, environment or data file that, when imported or run, executes code outside the script sandbox or reads files;
- a website opened in a tab that reaches the main process or another profile's data;
- secrets that appear unmasked in logs, history or reports;
- traffic of a profile that is not routed through the inspector being decrypted or trusted.

The traffic inspector decrypts HTTPS for the profiles you route through it; that is its purpose and not a vulnerability.
