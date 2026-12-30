# ipam-mcp in Claude Code: plan acme-shop's AWS network, write the tfvars, plan it with OpenTofu.
# Run from the repo root: vhs docs/demo/claude.tape
Output docs/demo/claude.gif
Output docs/demo/claude.mp4
Set Shell zsh
Set FontSize 17
Set Width 1280
Set Height 760
Set Padding 24
Set Theme "Builtin Dark"
Set TypingSpeed 35ms

Hide
Type "export DEMO=/tmp/acme-shop && docs/demo/prepare.sh $DEMO && cd $DEMO && export TF_PLUGIN_CACHE_DIR=${TMPDIR:-/tmp}/ipam-mcp-demo-plugins && PROMPT='acme-shop $ ' && clear" Enter
Sleep 20s
Show

Type "claude mcp add ipam -- npx -y github:kevin-burns/ipam-mcp#v0.1.0"
Sleep 1s
# Off camera: run it and clear its output, which shows the home folder path.
Hide
Enter
Sleep 3s
Type "clear" Enter
Sleep 1s
Show
Type "claude --model sonnet --allowedTools mcp__ipam Write" Enter
# Claude Code asks to trust a new folder; "No, exit" is the default. Off camera: choose Yes.
Hide
Sleep 6s
Down
Enter
Sleep 6s
Show
Type@15ms "Plan the acme-shop AWS network with the ipam tools: supernet 10.20.0.0/16, one VPC for eu-central-1 that uses the whole /16, a /20 prod landing zone with public, app and data subnets in zones a and b. App subnets need 500 hosts, the others are /24. Write the flat Terraform export to ip-plan.auto.tfvars, then show the subnets and the IPAM Planner link."
Sleep 1s
Enter
Sleep 90s
# Off camera: exit, and clear the resume line with its session id.
Hide
Type "/exit"
Enter
Sleep 4s
Type "clear" Enter
Sleep 1s
Show
Type "tofu plan -no-color | grep -A8 'Changes to Outputs'" Enter
Sleep 12s
