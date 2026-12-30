# ipam-mcp in opencode with GLM 5.3 Flash: the same task, a different agent and model.
# Run from the repo root: vhs docs/demo/opencode.tape
Output docs/demo/opencode.gif
Output docs/demo/opencode.mp4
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

Type "opencode mcp add ipam -- npx -y github:kevin-burns/ipam-mcp#v0.1.0" Enter
Sleep 3s
Type@15ms "opencode run --auto 'Plan the acme-shop AWS network with the ipam tools: supernet 10.20.0.0/16, one VPC for eu-central-1 that uses the whole /16, a /20 prod landing zone with public, app and data subnets in zones a and b. App subnets need 500 hosts, the others are /24. Write the flat Terraform export to ip-plan.auto.tfvars, then show each subnet name with its CIDR, and the IPAM Planner link. Do not list files and add no other commentary.'"
Sleep 1s
Enter
Sleep 50s
Type "tofu plan -no-color | grep -A8 'Changes to Outputs'" Enter
Sleep 12s
