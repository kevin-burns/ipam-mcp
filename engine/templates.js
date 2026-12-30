// Starting points. Plain data in the planning-config shape; the page deep-copies before use.

const s = (name, prefix, comment, extra = {}) => ({ kind: "subnet", name, prefix, comment, children: [], ...extra });

export const TEMPLATES = {
  azure: {
    label: "Azure hub and landing zones",
    config: {
      cloud: "azure",
      supernets: ["10.0.0.0/8"],
      existing: [{ cidr: "192.168.0.0/16", label: "on-prem HQ" }],
      tree: [
        { kind: "region", name: "westeurope", prefix: 16, growth: 1, comment: "primary region", children: [
          { kind: "hub", name: "connectivity-hub", prefix: 22, comment: "shared network services", children: [
            s("GatewaySubnet", 27, "VPN or ExpressRoute gateway, /27 recommended"),
            s("AzureFirewallSubnet", 26, "Azure Firewall, /26 minimum"),
            s("AzureFirewallManagementSubnet", 26, "Azure Firewall management traffic"),
            s("AzureBastionSubnet", 26, "Azure Bastion"),
            s("RouteServerSubnet", 27, "Azure Route Server"),
          ] },
          { kind: "platform", name: "identity", prefix: 24, comment: "domain controllers and DNS", children: [] },
          { kind: "landingzone", name: "lz-corp-01", profile: "medium", comment: "internal workloads", children: [
            s("app", null, "application tier", { hosts: 500 }),
            s("data", null, "databases", { hosts: 200 }),
          ] },
          { kind: "reserved", name: "aks-future", prefix: 21, comment: "held for a future AKS range", children: [] },
        ] },
        { kind: "region", name: "northeurope", prefix: 16, comment: "recovery region", children: [] },
      ],
    },
  },
  aws: {
    label: "AWS VPC across two zones",
    config: {
      cloud: "aws",
      supernets: ["10.1.0.0/16"],
      existing: [],
      tree: [
        { kind: "region", name: "eu-central-1", prefix: 16, comment: "production VPC, one subnet per zone per tier", children: [
          { kind: "landingzone", name: "prod", prefix: 20, growth: 1, comment: "public and private tiers, room for a third zone", children: [
            s("public-a", 24, "zone a, internet gateway route"),
            s("public-b", 24, "zone b, internet gateway route"),
            s("app-a", null, "zone a, NAT route", { hosts: 500 }),
            s("app-b", null, "zone b, NAT route", { hosts: 500 }),
            s("data-a", null, "zone a, no internet route", { hosts: 250 }),
            s("data-b", null, "zone b, no internet route", { hosts: 250 }),
          ] },
        ] },
      ],
    },
  },
  gcp: {
    label: "Google Cloud VPC with regional subnets",
    config: {
      cloud: "gcp",
      supernets: ["10.2.0.0/16"],
      existing: [],
      tree: [
        { kind: "region", name: "vpc-global", prefix: 16, growth: 1, comment: "the VPC is global; its subnets are regional", children: [
          s("europe-west1", 24, "regional subnet"),
          s("europe-west3", 24, "regional subnet"),
          s("us-central1", 24, "regional subnet"),
          s("europe-west1-gke", null, "GKE nodes; pod and service ranges are secondary ranges", { hosts: 250 }),
          { kind: "reserved", name: "future-region", prefix: 22, comment: "held for another region", children: [] },
        ] },
      ],
    },
  },
  stackit: {
    label: "STACKIT prod and non-prod network areas",
    config: {
      cloud: "stackit",
      supernets: ["10.0.0.0/14"],
      existing: [],
      tree: [
        { kind: "region", name: "prod", prefix: 16, comment: "production network area", minPrefix: 24, maxPrefix: 28, defaultPrefix: 26, children: [
          s("firewall-lan", 28, "firewall LAN interface", { role: "firewall-lan" }),
          s("firewall-wan", 28, "firewall WAN interface", { role: "firewall-wan" }),
        ] },
        { kind: "region", name: "nonprod", prefix: 16, comment: "development and test network area", minPrefix: 24, maxPrefix: 28, defaultPrefix: 26, children: [
          s("firewall-lan", 28, "firewall LAN interface", { role: "firewall-lan" }),
          s("firewall-wan", 28, "firewall WAN interface", { role: "firewall-wan" }),
        ] },
        { kind: "transfer", name: "prod-transfer", area: "prod", prefix: 24, comment: "cannot be enlarged later; its size caps the projects in the area", children: [] },
        { kind: "transfer", name: "nonprod-transfer", area: "nonprod", prefix: 24, comment: "cannot be enlarged later; its size caps the projects in the area", children: [] },
      ],
    },
  },
};
