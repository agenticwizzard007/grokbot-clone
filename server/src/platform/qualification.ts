/** Bounded initial qualification bootstrap (owner decision t210u, option A).
 *
 * The provisioner normally refuses to start until the exact host image has all five
 * approved release gates. Two of those gates need two already provisioned isolated
 * tenants, so an operator may enable one explicit, expiring bootstrap for one exact
 * digest-pinned image. While it is active and the image is still unqualified, the
 * provisioner runs only lifecycle jobs for at most two internal qualification tenants.
 * Customer jobs stay queued and new customer signups are refused. Nothing here writes,
 * seeds or approves release_gates rows; qualification still comes only from evidence
 * recorded and approved with release-gates-cli. */
import type {Pool,PoolClient} from 'pg';
import {pinnedImage} from '../runtime/container-policy.js';
import {assertProvisioningImage,imageQualified,tenantDriver} from './release-policy.js';

export const maxQualificationTenants=2;
export const maxBootstrapDays=30;
export const qualificationLock="SELECT pg_advisory_xact_lock(hashtext('swarm-qualification-bootstrap'))";
type Query=Pick<PoolClient,'query'>;
export type QualificationBootstrap={id:string;image_digest:string;approved_by:string;decision:string;enabled_at:Date;expires_at:Date;disabled_at:Date|null;disabled_by:string|null;active:boolean};
export const bootstrapColumns='id,image_digest,approved_by,decision,enabled_at,expires_at,disabled_at,disabled_by,(disabled_at IS NULL AND expires_at>clock_timestamp()) AS active';

/** A Fly host image reference bound to one registry digest, never a tag or a bare local digest. */
export function bootstrapImage(image:string){
  if(!/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(image))throw new Error('Qualification requires an exact registry/app@sha256:<digest> host image.');
  return pinnedImage(image);
}
/** The enabled, unexpired bootstrap for exactly this image, if any. */
export async function activeBootstrap(database:Query,image:string):Promise<QualificationBootstrap|null>{
  pinnedImage(image);
  return (await database.query(`SELECT ${bootstrapColumns} FROM qualification_bootstraps
    WHERE image_digest=$1 AND disabled_at IS NULL AND expires_at>clock_timestamp()`,[image])).rows[0]??null;
}
/** Most recently enabled bootstrap, whether active, expired or disabled. */
export async function latestBootstrap(database:Query):Promise<QualificationBootstrap|null>{
  return (await database.query(`SELECT ${bootstrapColumns} FROM qualification_bootstraps ORDER BY enabled_at DESC,id DESC LIMIT 1`)).rows[0]??null;
}

/** Customer signups stay locked once a qualification run has begun until the image of
 * the most recent bootstrap has all five approved gates. Disabling or letting an
 * unqualified bootstrap expire does not reopen signups. Before any bootstrap exists the
 * platform cannot know the provisioner image, so the provisioning step (the provisioner
 * refuses to start, and holds customer jobs in qualification mode) remains the lock. */
export async function customerSignupsLocked(database:Query){
  const latest=await latestBootstrap(database);
  return !!latest&&!(await imageQualified(database,latest.image_digest));
}

export type ProvisionerMode={mode:'qualified'|'docker'}|{mode:'qualification';bootstrap:string;expiresAt:Date;approvedBy:string;decision:string};
/** Startup decision for the provisioner. A fully qualified image (or the explicit Docker
 * opt-in) behaves exactly as before. Otherwise the provisioner may start only with an
 * active, unexpired bootstrap for this exact image; without one it fails with the same
 * qualification error as before. */
export async function provisionerMode(database:Pool|PoolClient,image:string,env:NodeJS.ProcessEnv=process.env):Promise<ProvisionerMode>{
  if(tenantDriver(env)!=='fly'){await assertProvisioningImage(database,image,env);return {mode:'docker'};}
  pinnedImage(image);
  if(await imageQualified(database,image)){await assertProvisioningImage(database,image,env);return {mode:'qualified'};}
  const bootstrap=await activeBootstrap(database,image);
  if(!bootstrap){await assertProvisioningImage(database,image,env);return {mode:'qualified'};}
  return {mode:'qualification',bootstrap:bootstrap.id,expiresAt:bootstrap.expires_at,approvedBy:bootstrap.approved_by,decision:bootstrap.decision};
}

/** Which lifecycle jobs a provisioner in qualification mode may claim right now.
 *  all: the image is fully qualified, everything behaves as in ordinary provisioning.
 *  qualification: only jobs of internal qualification tenants.
 *  teardown: the bootstrap was disabled or expired; only deletion of qualification tenants. */
export type LifecycleScope='all'|'qualification'|'teardown';
export async function qualificationScope(database:Query,image:string):Promise<LifecycleScope>{
  if(await imageQualified(database,image))return 'all';
  return await activeBootstrap(database,image)?'qualification':'teardown';
}
