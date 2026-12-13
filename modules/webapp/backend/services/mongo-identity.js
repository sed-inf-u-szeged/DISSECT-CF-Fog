const { ObjectId } = require('mongodb');

function asObjectId(value) {
    if (value instanceof ObjectId) {
        return value;
    }
    return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)
        ? new ObjectId(value)
        : null;
}

function requireObjectId(value) {
    const id = asObjectId(value);
    if (!id) {
        throw new TypeError('Expected a valid MongoDB ObjectId');
    }
    return id;
}

function idKey(value) {
    const id = asObjectId(value);
    return id ? id.toHexString() : null;
}

// Accept legacy string references without changing existing database records.
function referenceMatch(value) {
    const id = requireObjectId(value);
    return { $in: [id, id.toHexString()] };
}

async function findUserByReference(users, value) {
    const id = asObjectId(value);
    if (!id) {
        return null;
    }
    const canonical = id.toHexString();
    const legacy = typeof value === 'string' ? value : canonical;
    // JWTs and job references both carry the ID as a string after JSON serialization.
    // Prefer the current BSON ID, then an exact or canonical legacy string ID.
    const currentUser = await users.findOne({ _id: id });
    if (currentUser) return currentUser;
    const legacyUser = await users.findOne({ _id: legacy });
    return legacyUser || (legacy !== canonical ? users.findOne({ _id: canonical }) : null);
}

module.exports = { asObjectId, requireObjectId, idKey, referenceMatch, findUserByReference };
