# ipam-mcp

An MCP server for [IPAM Planner](https://ipam.kevinburns.de). It lets an AI agent plan IP
address space for Azure, AWS, Google Cloud, STACKIT or on-premises networks, from a supernet
down to subnets. A person then checks the result in the planner before anyone uses it.

The server runs on your own machine and talks to your MCP client over stdio. It opens no port
and makes no network requests, and none of its tools write files. A share link carries the
plan in the URL fragment (`#p=…`), which browsers do not send to the web server.

## Add it to your agent

Claude Code:

```sh
claude mcp add ipam -- npx -y ipam-mcp
```

Claude Desktop, and other clients that read an `mcpServers` file:

```json
{
  "mcpServers": {
    "ipam": { "command": "npx", "args": ["-y", "ipam-mcp"] }
  }
}
```

It needs Node.js 20 or later.

## Tools

All six tools only read and compute.

| Tool | What it does |
| --- | --- |
| `list_templates` | The starting layouts: Azure hub and landing zones, an AWS VPC across two zones, a Google Cloud VPC with regional subnets, and STACKIT prod and non-prod network areas. Each is a complete planning config. |
| `cloud_facts` | Each platform's reserved addresses per subnet and the ranges a network may not use. Also the block kinds and how they nest, the size profiles, the export formats and the size limits. |
| `build_plan` | Carves the supernets into a tree of blocks. Returns each block's CIDR and free addresses, the ip-plan JSON, a text outline, and a link that opens the plan in IPAM Planner. On a problem it lists every error at once. |
| `render_plan` | One export, as text: `tfvars`, `hcl` (locals) or `flat` (flat maps) for Terraform and OpenTofu; `netbox` for NetBox's prefix import; `stackit` for stackit-landing-zone's `connectivity` variable; `csv`, `yaml`, `txt` or `json`. |
| `open_share_link` | Turns an IPAM Planner link back into a config, so a plan a person changed on the page can go back to the agent. |
| `read_table` | Reads ranges from a spreadsheet paste, a CSV or a NetBox prefix export, and nests them into a tree to start from. |

The `design_network` prompt has the agent ask for the platform, the supernet, the ranges
already in use, the regions, the landing zones and the subnet sizes. It then builds the plan
one level at a time, checking each level with you, gives you the planner link, and renders
the export for where the plan is going.

## What the planner guarantees

The engine is the same one the planner page runs. Within a plan:

- no two blocks overlap;
- every block lies inside its parent;
- every block is aligned to its own size;
- no block touches a range you listed as already in use, or a range the platform forbids.

Given the same input, it always produces the same CIDRs. The plan covers only the ranges you
give it, so it cannot see a network you didn't mention.

## Using the exports in Terraform

`render_plan` returns text with a suggested file name, such as `ip-plan.auto.tfvars`. The
agent puts it into your repository with its own file tools, and your client asks before it
writes. The tests run every Terraform export of every template through a real `tofu plan`.

## Development

```sh
npm install
npm test
```

`npm test` checks the engine copy, runs every tool end to end over stdio with the official
MCP client, and plans the Terraform exports with OpenTofu or Terraform when one is installed.

The files in `engine/` are copied from IPAM Planner with `npm run sync`, which expects a
checkout of IPAM Planner next to this one. Don't edit them here: `npm test` fails if they
differ from `engine/VERSION`.

## License

This repository has two licenses:

- **Everything outside `engine/`** (the MCP server, tests and tools) is licensed under the
  [Apache License 2.0](LICENSE).
- **`engine/`**, the IPAM Planner engine and templates, is © Kevin Burns, all rights
  reserved. [engine/LICENSE](engine/LICENSE) lets you run it unmodified as part of this
  package and use the plans it produces as you like.
