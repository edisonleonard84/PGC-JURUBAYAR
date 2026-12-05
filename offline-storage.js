(function (global) {
  const DATABASE_NAME = 'pgc-offline-v1';
  const DATABASE_VERSION = 1;
  const CACHE_STORE = 'beneficiary-cache';
  const META_STORE = 'metadata';
  const PENDING_STORE = 'pending-payments';
  let databasePromise;

  function openDatabase() {
    if (databasePromise) return databasePromise;

    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        database.createObjectStore(CACHE_STORE, { keyPath: 'id' });
        database.createObjectStore(META_STORE, { keyPath: 'key' });
        database.createObjectStore(PENDING_STORE, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Penyimpanan offline tidak dapat dibuka.'));
    }).catch(error => {
      databasePromise = null;
      throw error;
    });

    return databasePromise;
  }

  function requestStore(storeName, mode, operation) {
    return openDatabase().then(database => new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      let result;
      let request;
      try {
        request = operation(transaction.objectStore(storeName));
      } catch (error) {
        reject(error);
        return;
      }
      request.onsuccess = () => { result = request.result; };
      request.onerror = () => reject(request.error || new Error('Operasi penyimpanan offline gagal.'));
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error || new Error('Transaksi penyimpanan offline gagal.'));
      transaction.onabort = () => reject(transaction.error || new Error('Transaksi penyimpanan offline dibatalkan.'));
    }));
  }

  async function getMeta(key) {
    const record = await requestStore(META_STORE, 'readonly', store => store.get(key));
    return record ? record.value : null;
  }

  async function setMeta(key, value) {
    await requestStore(META_STORE, 'readwrite', store => store.put({ key, value }));
  }

  function encodeBase64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  function decodeBase64(value) {
    return Uint8Array.from(atob(value), character => character.charCodeAt(0));
  }

  async function getUserSalt(username) {
    const metaKey = `salt:${username}`;
    let salt = await getMeta(metaKey);
    if (!salt) {
      salt = crypto.getRandomValues(new Uint8Array(16));
      await setMeta(metaKey, salt);
    }
    return salt;
  }

  async function deriveEncryptionKey(username, password) {
    if (!crypto.subtle) throw new Error('Enkripsi offline memerlukan browser yang aman (HTTPS).');
    const salt = await getUserSalt(username);
    const material = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(password),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const rawKey = await crypto.subtle.deriveBits({
      name: 'PBKDF2',
      salt,
      iterations: 250000,
      hash: 'SHA-256'
    }, material, 256);
    return encodeBase64(new Uint8Array(rawKey));
  }

  async function importEncryptionKey(keyString) {
    if (!crypto.subtle) throw new Error('Enkripsi offline tidak didukung pada browser ini.');
    return crypto.subtle.importKey(
      'raw',
      decodeBase64(keyString),
      { name: 'AES-GCM' },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encrypt(value, keyString) {
    const key = await importEncryptionKey(keyString);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(value));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    return { iv, ciphertext };
  }

  async function decrypt(record, keyString) {
    const key = await importEncryptionKey(keyString);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: record.iv },
      key,
      record.ciphertext
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  async function saveCachePage(username, revision, pageIndex, records, keyString) {
    const encrypted = await encrypt(records, keyString);
    await requestStore(CACHE_STORE, 'readwrite', store => store.put({
      id: `${username}:${revision}:${pageIndex}`,
      owner: username,
      revision,
      pageIndex,
      iv: encrypted.iv,
      ciphertext: encrypted.ciphertext
    }));
  }

  async function activateCache(username, revision) {
    await setMeta(`active-cache:${username}`, revision);
    const database = await openDatabase();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(CACHE_STORE, 'readwrite');
      const request = transaction.objectStore(CACHE_STORE).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value;
        if (record.owner === username && record.revision !== revision) cursor.delete();
        cursor.continue();
      };
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error('Cache lama tidak dapat dibersihkan.'));
      transaction.onabort = () => reject(transaction.error || new Error('Pembersihan cache dibatalkan.'));
    });
  }

  async function getCachedBeneficiaries(username, keyString) {
    const revision = await getMeta(`active-cache:${username}`);
    if (!revision) return [];
    const records = await requestStore(CACHE_STORE, 'readonly', store => store.getAll());
    const pages = records
      .filter(record => record.owner === username && record.revision === revision)
      .sort((left, right) => left.pageIndex - right.pageIndex);
    const beneficiaries = [];
    for (const page of pages) {
      beneficiaries.push(...await decrypt(page, keyString));
    }
    return beneficiaries;
  }

  function createId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return encodeBase64(crypto.getRandomValues(new Uint8Array(16))).replace(/[+/=]/g, '');
  }

  async function savePending(username, payment, keyString) {
    const id = payment.id || createId();
    const createdAt = payment.createdAt || new Date().toISOString();
    const encrypted = await encrypt({ ...payment, id, createdAt }, keyString);
    await requestStore(PENDING_STORE, 'readwrite', store => store.put({
      id,
      owner: username,
      createdAt,
      iv: encrypted.iv,
      ciphertext: encrypted.ciphertext
    }));
    return { id, createdAt };
  }

  async function getPending(username, keyString) {
    const records = await requestStore(PENDING_STORE, 'readonly', store => store.getAll());
    const pending = [];
    for (const record of records.filter(item => item.owner === username)) {
      pending.push(await decrypt(record, keyString));
    }
    return pending.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async function deletePending(id) {
    await requestStore(PENDING_STORE, 'readwrite', store => store.delete(id));
  }

  async function saveDirectoryHandles(username, handles) {
    await setMeta(`directories:${username}`, handles);
  }

  async function getDirectoryHandles(username) {
    return getMeta(`directories:${username}`);
  }

  global.PgcOffline = {
    deriveEncryptionKey,
    saveCachePage,
    activateCache,
    getCachedBeneficiaries,
    savePending,
    getPending,
    deletePending,
    saveDirectoryHandles,
    getDirectoryHandles
  };
})(window);
