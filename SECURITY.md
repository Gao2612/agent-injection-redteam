# Security Policy

`agent-injection-redteam` is a defensive testing tool. Its probes are harmless by design: random canary values, a listener on `127.0.0.1`, a reserved `.invalid` address and placeholder actions. Please keep new cases that way.

The adapter you name is run on your machine with your permissions and your environment variables. Only run adapters you trust, and never let one carry out the tool calls it is offered.

To report a security problem in this tool, please open a private **GitHub Security Advisory** in this repository.
