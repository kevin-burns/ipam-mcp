<p align="center">
  <img src="docs/social-preview.png" width="640" alt="ipam-mcp for IPAM Planner. Your agent plans the address space. You check it. A build_plan result shows westeurope 10.40.0.0/18 and GatewaySubnet 10.40.8.192/27 over a map of nested address blocks.">
</p>

# ipam-mcp

ipam-mcp is an MCP server for [IPAM Planner](https://ipam.kevinburns.de). An AI agent uses it
to plan IP address space for Azure, AWS, Google Cloud, STACKIT or on-premises networks. The
agent plans from the supernet down to the subnets. A person checks the plan in IPAM Planner
before anyone uses it.

<a href="https://youtu.be/mvWokSnJUZQ"><img src="docs/media/ipam-mcp-demo.gif" width="720" alt="Demo, 16 seconds at 1.5x speed: Claude Code gets a plain-words request for the acme-shop AWS network, calls the ipam tools, and shows the subnets, app-a 10.20.0.0/23 to data-b 10.20.7.0/24, with an IPAM Planner link."></a>

The full demo (63 seconds, narrated, with captions) is on [YouTube](https://youtu.be/mvWokSnJUZQ):
Claude Code and opencode plan the same AWS network, and OpenTofu plans it from the export. The
video and its subtitles are also in [docs/media](docs/media). The blog post
[Your Agent Plans the Address Space. You Check It.](https://techblog.kevinburns.de/ipam-mcp/)
explains why ipam-mcp exists and how it was built.

The server runs on your computer. It talks to your MCP client over stdio. It opens no network
port and sends no network requests. Its tools do not write files.

## What you need

- Node.js 20 or later.
- An MCP client, for example Claude Code or Claude Desktop.

You do not need an npm account. `npx` gets the server from GitHub.

## Install

### Claude Code

1. Run this command:

   ```sh
   claude mcp add ipam -- npx -y github:kevin-burns/ipam-mcp#v0.2.0
   ```

2. Start a new Claude Code session.
3. Run `/mcp` and check that `ipam` is connected.

### opencode

1. Go to the root folder of your project.
2. Run this command:

   ```sh
   opencode mcp add ipam -- npx -y github:kevin-burns/ipam-mcp#v0.2.0
   ```

3. Run `opencode mcp list` and check that `ipam` is connected.

Note: `opencode mcp add` writes the server to `opencode.json` in the current folder. The server
is then available only in that project. To make it available in all projects, add `--global`:

```sh
opencode mcp add --global ipam -- npx -y github:kevin-burns/ipam-mcp#v0.2.0
```

Note: `opencode run` asks before it writes a file. In a script, `opencode run --auto` approves
the write of the export file. Use `--auto` only in a project where you accept file writes
without a question.

### Claude Desktop and other MCP clients

1. Open the MCP configuration file of your client.
2. Add this entry to `mcpServers`:

   ```json
   {
     "mcpServers": {
       "ipam": { "command": "npx", "args": ["-y", "github:kevin-burns/ipam-mcp#v0.2.0"] }
     }
   }
   ```

3. Restart the client.

The first start downloads the server and its dependencies from GitHub and npm.

## Make a plan

1. Ask your agent to use the `design_network` prompt, or ask it to plan a network with the
   ipam tools.
2. Tell the agent the platform, the supernet and the ranges that are already in use.
3. Tell the agent the regions, the hubs and landing zones, and the size of each subnet.
4. Check each level that the agent shows you. The agent plans the regions first, then the
   hubs and landing zones, then the subnets.
5. Open the IPAM Planner link that the agent gives you. Check the plan on the map.
6. If you change the plan in IPAM Planner, copy the new link and send it to the agent.
7. Tell the agent where the plan goes: Terraform, OpenTofu, NetBox, STACKIT or a spreadsheet.
8. Read the export that the agent shows you. Let the agent write it to a file only after you
   agree.

## Tools

The six tools only read and calculate.

| Tool | What it does |
| --- | --- |
| `list_templates` | Gives the four starting layouts as complete configs: Azure hub and landing zones, an AWS VPC across two zones, a Google Cloud VPC with regional subnets, and STACKIT prod and non-prod network areas. |
| `cloud_facts` | Gives the rules of each platform. These are the addresses reserved in each subnet and the ranges that a network cannot use. It also gives the block kinds, how they nest, the size profiles, the export formats and the size limits. |
| `build_plan` | Puts the blocks into the supernets. It gives the CIDR and the free addresses of each block, the checked config, the ip-plan JSON, a text outline and an IPAM Planner link. If there are problems, it gives all of them together. With `previous`, it also lists each block that moves. With `pin: true`, it fixes each block at its range. |
| `render_plan` | Gives one export as text. Use `tfvars`, `hcl` or `flat` for Terraform and OpenTofu, `netbox` for the NetBox prefix import, and `stackit` for the `connectivity` variable of stackit-landing-zone. Use `csv`, `yaml`, `txt` or `json` for other uses. |
| `open_share_link` | Changes an IPAM Planner link back into a config. |
| `read_table` | Reads ranges from a spreadsheet paste, a CSV file or a NetBox prefix export, and puts them into a tree. |

To change a plan, the agent edits the config from `build_plan` and calls `build_plan` again.

## What the plan guarantees

The server uses the same engine as the IPAM Planner page. In each plan:

- No two blocks overlap.
- Each block is inside its parent.
- Each block is aligned to its size.
- No block overlaps a range that you gave as in use.
- No block overlaps a range that the platform does not allow.

The same input always gives the same CIDRs. The plan knows only the ranges that you give it.
Give the agent every range that is already in use.

## Add blocks to a deployed network

The engine places the largest blocks first. If you add a block that is larger than a block
already in the plan, the smaller block can move to a different range. A deployed subnet that
moves must be rebuilt.

To keep deployed blocks in place:

1. When the plan is deployed, tell the agent. The agent calls `build_plan` with `pin: true`.
   Each block then has a fixed CIDR.
2. Keep the link or the config from that call. New blocks go into the free space.
3. When the agent changes a plan, it gives the earlier link as `previous`. Then `build_plan`
   lists each block that moves, for example:

   ```text
   1 placed block moves compared with previous: vpc/dev 10.20.16.0/21 → 10.20.32.0/21
   (and the 2 blocks inside it)
   ```

If your network is not in a plan yet, export its ranges to a sheet or a NetBox CSV file. The
agent reads them with `read_table`. Each range from `read_table` has a fixed CIDR.

The IPAM Planner page does the same. When you open a plan from a link, a file or an import, the
page shows a warning if an edit moves a block. **Pin all** fixes each block at its range.

## When a block does not fit

The engine places the largest blocks first. Thus the block in the error is often not the block
to change. The error names each block and range that uses the space, for example:

```text
region "westeurope" (/18) does not fit inside 10.40.0.0/16: the space is taken by region
"northeurope" 10.40.0.0/16. Make a block smaller or add a supernet
```

## Use an export in Terraform

`render_plan` gives the export text and a file name, for example `ip-plan.auto.tfvars`. The
agent writes the file into your repository with its own file tools. Your MCP client asks you
before each write. Review the change in Git as usual.

The tests put every Terraform export of every template through `tofu plan`.

## Development

```sh
npm install
npm test
```

`npm test` does three checks:

1. It checks that the files in `engine/` agree with `engine/VERSION`.
2. It starts the server over stdio and calls each tool with the official MCP client.
3. It runs the Terraform exports through OpenTofu or Terraform, if one of them is installed.

The files in `engine/` are copies from IPAM Planner. The IPAM Planner source is not public, so
only its maintainer updates these copies. Do not edit them here: `npm test` fails if they
change. If a plan is wrong, open an issue with the config that you used.

## License

This repository has two licenses. [NOTICE](NOTICE) states the split:

- The files outside `engine/` use the [Apache License 2.0](LICENSE). These are the MCP server,
  the tests and the tools.
- The files in `engine/` are the IPAM Planner engine and templates. They are © Kevin Burns, all
  rights reserved. [engine/LICENSE](engine/LICENSE) lets you run them without changes as part
  of this package. You can use the plans that they make in any way.
