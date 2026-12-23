import { useEffect, useState } from 'react';
import { subscribeToUser, subscribeToUsers } from '../firebase/userService';
import type { UserDocument } from '../firebase/userService';

export const useUsername = (uid: string | null | undefined): string | null => {
  const [username, setUsername] = useState<string | null>(null);

  useEffect(() => {
    if (!uid) {
      setUsername(null);
      return;
    }

    return subscribeToUser(uid, (user: UserDocument | null) => {
      setUsername(user?.username ?? null);
    });
  }, [uid]);

  return username;
};

// Stable key for a set of uids, so a new array with the same ids doesn't resubscribe
const toUidsKey = (uids: string[]): string => [...new Set(uids)].sort().join(',');

// Live user docs for a set of uids. Subscriptions follow the *set* of ids rather than the
// array identity, so re-renders that rebuild the array don't tear the listeners down.
export const useUsers = (uids: string[]): Map<string, UserDocument | null> => {
  const [users, setUsers] = useState<Map<string, UserDocument | null>>(new Map());
  const uidsKey = toUidsKey(uids);

  useEffect(() => {
    const ids = uidsKey ? uidsKey.split(',') : [];
    if (ids.length === 0) {
      setUsers(new Map());
      return;
    }

    return subscribeToUsers(ids, (userDocs) => {
      const map = new Map<string, UserDocument | null>();
      userDocs.forEach(u => map.set(u.uid, u));
      ids.forEach(uid => { if (!map.has(uid)) map.set(uid, null); });
      setUsers(map);
    });
  }, [uidsKey]);

  return users;
};

export const useUsernames = (uids: string[]): Map<string, string | null> => {
  const users = useUsers(uids);
  const usernames = new Map<string, string | null>();
  users.forEach((user, uid) => usernames.set(uid, user?.username ?? null));
  return usernames;
};
