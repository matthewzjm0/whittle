"use client";

import type { Dispatch, SetStateAction } from "react";
import type { Conversation, StudioState } from "./studio-state";
import s from "./studio.module.css";

type ConversationListProps = {
  state: StudioState;
  setState: Dispatch<SetStateAction<StudioState>>;
  conversation?: Conversation;
  busy: boolean;
  ready: boolean;
  search: string;
  setSearch: (search: string) => void;
  onCreate: () => void;
  onOpen: (id: string) => void;
};

/** Chat sidebar: new conversation, search and the conversation list. */
export function ConversationList({ state, setState, conversation, busy, ready, search, setSearch, onCreate, onOpen }: ConversationListProps) {
  return <>
    <button className={s.newChat} disabled={busy || !ready} onClick={onCreate}>+ New conversation</button>
    <input className={s.search} aria-label="Search conversations" placeholder="Search conversations..." value={search} onChange={(e) => setSearch(e.target.value)} />
    <div className={s.conversationList}>
      {state.conversations.filter((c) => `${c.title} ${c.messages.map((m) => m.content).join(" ")}`.toLowerCase().includes(search.toLowerCase())).map((c) => <div key={c.id} className={`${s.conversationRow} ${c.id === conversation?.id ? s.activeConversation : ""}`}>
        <button disabled={busy} onClick={() => onOpen(c.id)}><strong>{c.title}</strong><small>{c.messages.length} messages</small></button>
        <button className={s.deleteChat} disabled={busy} aria-label={`Delete ${c.title}`} onClick={() => {
          if (!window.confirm(`Delete "${c.title}" and its messages?`)) return;
          setState((p) => ({ ...p, conversations: p.conversations.filter((item) => item.id !== c.id), activeConversationId: p.activeConversationId === c.id ? p.conversations.find((item) => item.id !== c.id)?.id ?? null : p.activeConversationId }));
        }}>&times;</button>
      </div>)}
      {state.conversations.length === 0 && <p className={s.emptyNote}>Your conversations will appear here. Saved in this browser only.</p>}
    </div>
  </>;
}
