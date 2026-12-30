# acme-shop: a made-up AWS network that takes every CIDR from an IPAM Planner plan.
# The agent writes ip-plan.auto.tfvars with the ipam-mcp tool render_plan (format "flat").
# No address is typed by hand here.

terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

# Demo only: fake keys and skipped checks, so `tofu plan` runs without an AWS account.
provider "aws" {
  region                      = var.region
  access_key                  = "demo"
  secret_key                  = "demo"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

variable "region" {
  type    = string
  default = "eu-central-1"
}

# From ip-plan.auto.tfvars, written by IPAM Planner / ipam-mcp.
variable "ip_plan_cloud" { type = string }
variable "ip_plan_subnets" { type = map(string) }
variable "ip_plan_blocks" {
  type = map(object({ cidr = string, kind = string, name = string, parent = string }))
}

locals {
  vpc = one([for b in values(var.ip_plan_blocks) : b if b.kind == "region"])
  # Subnet names end in the zone letter: app-a goes to eu-central-1a.
  subnets = { for path, cidr in var.ip_plan_subnets : basename(path) => cidr }
}

resource "aws_vpc" "main" {
  cidr_block = local.vpc.cidr
  tags       = { Name = "acme-shop" }
}

resource "aws_subnet" "this" {
  for_each          = local.subnets
  vpc_id            = aws_vpc.main.id
  cidr_block        = each.value
  availability_zone = "${var.region}${substr(each.key, -1, 1)}"
  tags              = { Name = "acme-shop-${each.key}" }
}

output "subnets" {
  value = { for k, s in aws_subnet.this : k => s.cidr_block }
}
