# Security

`catch-bad-tests` reads files and prints. It should never run, import or change the code it audits, and never use the network. Anything that makes it do so is a security problem, and so is a crafted test file that makes it write or run something.

Please report it privately: open the repository's **Security** tab and choose **Report a vulnerability**. We aim to answer within a week. Please do not open a public issue for it.

Fixes go into the latest version only.
