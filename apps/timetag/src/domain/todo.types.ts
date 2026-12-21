export interface TodoItem {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Completed items are deliberately retained indefinitely. */
  completedAt: string | null;
}
