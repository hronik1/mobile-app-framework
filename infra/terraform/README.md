# Cloud infrastructure

This directory provisions a Kubernetes cluster with k3s through OpenTofu. Each cloud module implements the same [module contract](contract/CONTRACT.md).

## Layout

- `contract/contract.yaml` defines the inputs and outputs of every cloud module.
- `contract/CONTRACT.md` is generated from `contract/contract.yaml`. Do not edit it by hand.
- `contract/cloud-init.yaml.tftpl` installs k3s and is shared by every cloud module.
- `modules/<cloud>/` creates the virtual machines, network rules, DNS records, object storage, content delivery, and workload identities on one cloud. Keep cloud-specific configuration in this directory.
- `envs/<env>/` selects one cloud module for `sandbox`, `preprod`, or `prod`. Each environment stores its own state backend and sets its own input values. Before applying an environment, create its S3 state bucket and replace the placeholder bucket, account, and domain values. The `revision` file names the commit whose modules `./deploy infra` applies. Pre-prod and prod protect stateful resources from destruction; sandbox resources can be destroyed.

## Node bootstrap

Use Ubuntu LTS images with systemd. Render the shared template separately for the server and each agent with `templatefile()`, and pass the result as the virtual machine's user data.

The template takes these values:

| Value | Type | Meaning |
| --- | --- | --- |
| `role` | string | `server` or `agent`. |
| `k3s_version` | string | Exact k3s release, such as the default in the contract. |
| `k3s_token` | string | Secret shared by all nodes in the cluster. |
| `server_url` | string or null | HTTPS URL of the k3s server on port 6443 for an agent. Use `null` for the server. |
| `oidc_issuer_url` | string or null | Public HTTPS URL of the service-account token issuer, without a trailing slash. Use `null` to keep the default k3s issuer. |
| `tls_sans` | list(string) | DNS names or IP addresses to add to the server certificate. Specify at least one name for the server. Use an empty list for an agent. |

Template rendering fails before provisioning if a value is invalid. Mark rendered user data as sensitive because it contains the join token. Store OpenTofu state in an encrypted backend with restricted access.

The server disables the k3s ServiceLB and runs Traefik on host ports 80 and 443 on every node.

## Verify

From the repository root, run:

```sh
./verify cloud --static
./verify deploy --static
```

The first command checks that the generated contract document is current and runs OpenTofu validation, TFLint, and Trivy on each module under `modules/` and each environment under `envs/`. The second command checks for provider-specific identifiers in the shared files.

After changing `contract/contract.yaml`, regenerate the document from the repository root:

```sh
bun -e 'import { renderContract, CONTRACT_DOC } from "./packages/verify/src/cloud-checks.ts"; await Bun.write(CONTRACT_DOC, renderContract(await Bun.file("infra/terraform/contract/contract.yaml").text()));'
```

## Add a cloud

1. Create `modules/<cloud>/` with exactly the inputs and outputs in [the contract](contract/CONTRACT.md).
2. Validate the input values in the module, and render the shared cloud-init template for every node.
3. Add an OpenTofu test in the module that reads `contract/contract.yaml` and checks that the module matches it.
4. Point a sandbox environment at the new module.
5. Run the verification commands above. Then deploy to the new cloud and run the network and identity probes there. The cloud is supported only after those checks pass.
