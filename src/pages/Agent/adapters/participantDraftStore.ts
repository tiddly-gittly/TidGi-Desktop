import { create } from 'zustand';
export interface ParticipantDraftRequest {
  requestId: string;
  conversationId: string;
  text: string;
}
interface ParticipantDraftState {
  pending: Readonly<Record<string, ParticipantDraftRequest | undefined>>;
  request: (draft: ParticipantDraftRequest) => void;
  consume: (conversationId: string, requestId: string) => void;
}
export const useParticipantDraftStore = create<ParticipantDraftState>((set) => ({
  pending: {},
  request: draft => {
    set(state => ({ pending: { ...state.pending, [draft.conversationId]: draft } }));
  },
  consume: (conversationId, requestId) => {
    set(state => {
      if (state.pending[conversationId]?.requestId !== requestId) return state;
      const pending = { ...state.pending };
      delete pending[conversationId];
      return { pending };
    });
  },
}));
