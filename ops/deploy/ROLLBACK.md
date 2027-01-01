# Roll back an application release

Use this runbook when a release is unhealthy. If the canary analysis fails at 10% or 50%, Argo Rollouts aborts the rollout automatically and returns traffic to the previous ReplicaSet. Fix git afterward so that it matches the serving image.

## Roll back with the deploy command

Kargo automatically promotes new freight to pre-prod. Before you roll back, set `autoPromotionEnabled: false` for the affected stage in the Kargo `ProjectConfig` named `maf`, in namespace `maf`. Also terminate any Kargo `Promotion` that is running for that stage. This prevents Kargo from deploying the bad release again.

1. Run `./deploy status preprod` or `./deploy status prod` and record the current digest.
2. Run `./deploy rollback preprod` or `./deploy rollback prod`. The command writes the previous `image.digest` to `ops/deploy/values/preprod.yaml` on `env/preprod`, or opens a pull request against `main` that changes `ops/deploy/values/prod.yaml`.
3. Wait for the rollback to finish. Verify the [serving image](#verify-the-rollback).
4. Merge a fix to `main`. After the fixed image is published, restore `autoPromotionEnabled` to its previous value in the Kargo `ProjectConfig`.

Do not revert merge commits. Change only `image.digest`.

## Stop a canary immediately

1. Select the kubeconfig context for the affected environment.
2. Abort the rollout:

	```sh
	kubectl -n app patch rollout api --subresource=status --type=merge -p '{"status":{"abort":true}}'
	```

	Argo Rollouts returns traffic to the previous stable ReplicaSet and marks the rollout `Degraded`.

3. Disable automatic promotion in Kargo as described above.
4. Pause Argo CD auto-sync. Replace `ENV` with `preprod` or `prod`:

	```sh
	kubectl -n argocd patch application maf-ENV --type=merge -p '{"spec":{"syncPolicy":{"automated":null}}}'
	```

5. Edit `image.digest` in the environment's values file to the previous known-good digest. For pre-prod, commit and push that change to `env/preprod`. For prod, push a digest-only commit to `main`, using the emergency review process if branch protection requires it. Request review after the emergency.
6. Resume auto-sync:

	```sh
	kubectl -n argocd patch application maf-ENV --type=merge -p '{"spec":{"syncPolicy":{"automated":{"prune":true,"selfHeal":true,"allowEmpty":false}}}}'
	```

7. Verify the [serving image](#verify-the-rollback).

## Verify the rollback

1. Wait for the rollout:

	```sh
	kubectl -n app get rollout api
	kubectl -n app get analysisruns
	kubectl -n app get pods -l app.kubernetes.io/component=api -o custom-columns=NAME:.metadata.name,IMAGE:.spec.containers[0].image
	```

	The rollout must be `Healthy`, and every API pod must run the previous digest.

2. Replace `HOST` with the environment's `ingress.host`:

	```sh
	curl --fail --silent --show-error https://HOST/readyz
	curl --fail --silent --show-error https://HOST/api/v1/meta
	```

	`/readyz` must return `{"status":"ok"}`. `image_digest` in `/api/v1/meta` must equal the previous digest.

3. Run `./deploy status preprod` or `./deploy status prod`. Confirm that the same digest is healthy.

## Keep infrastructure and schema changes separate

An app rollback changes only the image digest in git. Terraform manages infrastructure such as VMs, networks, DNS, and storage, which the previous and current app versions share. Running Terraform during an app rollback could change or replace those resources without fixing the app. Fix infrastructure with a separate pull request.

Leave database migrations in place. Migrations use expand and contract, so the previous app version can run against the current schema. Fix schema problems with a new migration.
