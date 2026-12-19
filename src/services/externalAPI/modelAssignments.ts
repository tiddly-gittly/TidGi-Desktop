import type { ModelAssignments, ModelCatalogModel, ProviderAccountConfig } from 'memeloop';
import { hasUsableProviderCredentialReference } from './providerCredentials';

export function supportsAssignment(model: ModelCatalogModel | undefined, assignment: keyof ModelAssignments, routeId: string): boolean {
  const inputs = model?.modalities?.input;
  const outputs = model?.modalities?.output;
  const embedding = outputs?.includes('embedding') || /embed/i.test(model?.id ?? routeId) || /embed/i.test(model?.name ?? '');
  switch (assignment) {
    case 'default':
    case 'free':
      return !embedding && (inputs?.includes('text') ?? true) && (outputs?.includes('text') ?? true);
    case 'embedding':
      return embedding;
    case 'speech':
      return outputs?.includes('audio') ?? false;
    case 'imageGeneration':
      return outputs?.includes('image') ?? false;
    case 'transcriptions':
      return !!inputs?.includes('audio') && !!outputs?.includes('text');
  }
}

export function modelOptionsForAssignment(accounts: readonly ProviderAccountConfig[], assignment: keyof ModelAssignments) {
  return accounts.filter(account => account.enabled !== false && hasUsableProviderCredentialReference(account)).flatMap(account =>
    account.models.flatMap(route => {
      const model = account.catalogProvider?.models.find(candidate => candidate.id === route.modelId || candidate.id === route.wireModelId);
      return supportsAssignment(model, assignment, route.wireModelId) ? [[account, route, model] as const] : [];
    })
  );
}
