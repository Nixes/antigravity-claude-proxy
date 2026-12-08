/**
 * Schema sanitizer - schema transformation for the Google API.
 *
 * Verifies that complex nested array schemas are converted to Google's
 * protobuf format (uppercase type names) to fix issue #82:
 * "Proto field is not repeating, cannot start list"
 */
import { describe, it, expect } from 'vitest';
import { sanitizeSchema, cleanSchema } from './schema-sanitizer.js';

interface GoogleSchemaNode {
    type?: string;
    items?: GoogleSchemaNode;
    properties: Record<string, GoogleSchemaNode>;
    required?: string[];
}

type InputSchema = Record<string, unknown>;

/** Sanitize then clean, as the request converter does. */
function convertSchema(schema: InputSchema | null): GoogleSchemaNode {
    return cleanSchema(sanitizeSchema(schema)) as GoogleSchemaNode;
}

/**
 * Structural invariant: every schema node produced by cleanSchema must be
 * valid for Google's protobuf-based Schema format - specifically, every
 * ARRAY must carry exactly one object `items` schema, every type must be
 * one of Google's uppercase names, and only OBJECT nodes may carry
 * `properties`/`required`. Used by the tests below instead of asserting
 * one invented shape, so it catches any cause that produces the same
 * class of invalid payload (not just the literal repro schema).
 */
function assertGoogleSchemaValid(node: unknown, path = '$'): void {
    if (!node || typeof node !== 'object') return;
    const n = node as Partial<GoogleSchemaNode>;
    if (n.type === 'ARRAY' && (!n.items || typeof n.items !== 'object' || Array.isArray(n.items))) {
        throw new Error(`${path}: ARRAY without a single object items (got ${JSON.stringify(n.items)})`);
    }
    if (n.type && !['STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'OBJECT'].includes(n.type)) {
        throw new Error(`${path}: non-Google type ${n.type}`);
    }
    if (n.type !== 'OBJECT' && (n.properties || n.required)) {
        throw new Error(`${path}: non-OBJECT node carries properties/required`);
    }
    if (n.items) assertGoogleSchemaValid(n.items, `${path}.items`);
    for (const [k, v] of Object.entries(n.properties || {})) {
        assertGoogleSchemaValid(v, `${path}.properties[${k}]`);
    }
}

const manageTodoListSchema: InputSchema = {
    type: 'object',
    properties: {
        operation: { type: 'string', enum: ['write', 'read'] },
        todoList: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'number' },
                    title: { type: 'string' },
                    status: { type: 'string', enum: ['not-started', 'in-progress', 'completed'] }
                },
                required: ['id', 'title', 'status']
            }
        }
    },
    required: ['operation']
};

describe('schema sanitizer', () => {
    it('converts basic types to uppercase', () => {
        const result = convertSchema({ type: 'string', description: 'A test string' });
        expect(result.type).toBe('STRING');
    });

    it('converts object types', () => {
        const result = convertSchema({
            type: 'object',
            properties: {
                name: { type: 'string' },
                age: { type: 'integer' }
            }
        });
        expect(result.type).toBe('OBJECT');
        expect(result.properties.name.type).toBe('STRING');
        expect(result.properties.age.type).toBe('INTEGER');
    });

    it('converts array types with items', () => {
        const result = convertSchema({
            type: 'array',
            items: {
                type: 'string'
            }
        });
        expect(result.type).toBe('ARRAY');
        expect(result.items?.type).toBe('STRING');
    });

    it('converts a nested array inside an object (Claude Code TodoWrite-style schema)', () => {
        const result = convertSchema({
            type: 'object',
            properties: {
                todos: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'integer' },
                            title: { type: 'string' },
                            status: { type: 'string' }
                        }
                    }
                }
            }
        });

        expect(result.type).toBe('OBJECT');
        expect(result.properties.todos.type).toBe('ARRAY');
        expect(result.properties.todos.items?.type).toBe('OBJECT');
        expect(result.properties.todos.items?.properties.id.type).toBe('INTEGER');
        expect(result.properties.todos.items?.properties.title.type).toBe('STRING');
    });

    it('converts a complex nested structure with multiple array levels', () => {
        const result = convertSchema({
            type: 'object',
            properties: {
                tasks: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            name: { type: 'string' },
                            subtasks: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        step: { type: 'string' },
                                        completed: { type: 'boolean' }
                                    }
                                }
                            }
                        }
                    }
                },
                count: { type: 'number' }
            }
        });

        const taskItems = result.properties.tasks.items;
        const subtasks = taskItems?.properties.subtasks;
        expect(result.type).toBe('OBJECT');
        expect(result.properties.tasks.type).toBe('ARRAY');
        expect(taskItems?.type).toBe('OBJECT');
        expect(subtasks?.type).toBe('ARRAY');
        expect(subtasks?.items?.type).toBe('OBJECT');
        expect(subtasks?.items?.properties.completed.type).toBe('BOOLEAN');
        expect(result.properties.count.type).toBe('NUMBER');
    });

    it('cleanSchema handles anyOf and converts types', () => {
        // Test cleanSchema directly with anyOf (bypassing sanitizeSchema)
        const result = cleanSchema({
            type: 'object',
            properties: {
                value: {
                    anyOf: [
                        { type: 'string' },
                        { type: 'object', properties: { name: { type: 'string' } } }
                    ]
                }
            }
        }) as GoogleSchemaNode;

        expect(result.type).toBe('OBJECT');
        // anyOf gets flattened to best option (object type scores highest)
        expect(result.properties.value.type).toBe('OBJECT');
    });

    it('flattens and converts a nullable type array', () => {
        const result = convertSchema({
            type: 'object',
            properties: {
                optional: {
                    type: ['string', 'null']
                }
            }
        });

        expect(result.type).toBe('OBJECT');
        expect(result.properties.optional.type).toBe('STRING');
    });

    it('converts all primitive types correctly', () => {
        const result = convertSchema({
            type: 'object',
            properties: {
                str: { type: 'string' },
                num: { type: 'number' },
                int: { type: 'integer' },
                bool: { type: 'boolean' },
                arr: { type: 'array', items: { type: 'string' } },
                obj: { type: 'object', properties: { x: { type: 'string' } } }
            }
        });

        expect(result.properties.str.type).toBe('STRING');
        expect(result.properties.num.type).toBe('NUMBER');
        expect(result.properties.int.type).toBe('INTEGER');
        expect(result.properties.bool.type).toBe('BOOLEAN');
        expect(result.properties.arr.type).toBe('ARRAY');
        expect(result.properties.obj.type).toBe('OBJECT');
    });

    it('gives an empty schema a placeholder with uppercase types', () => {
        const result = convertSchema(null);

        expect(result.type).toBe('OBJECT');
        expect(result.properties.reason.type).toBe('STRING');
    });

    it('converts a real-world Claude Code ManageTodoList-style schema (issue #82)', () => {
        const result = convertSchema({
            type: 'object',
            properties: {
                operation: {
                    type: 'string',
                    enum: ['write', 'read']
                },
                todoList: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'number' },
                            title: { type: 'string' },
                            status: {
                                type: 'string',
                                enum: ['not-started', 'in-progress', 'completed']
                            }
                        },
                        required: ['id', 'title', 'status']
                    }
                }
            },
            required: ['operation']
        });

        const todoItems = result.properties.todoList.items;
        expect(result.type).toBe('OBJECT');
        expect(result.properties.operation.type).toBe('STRING');
        expect(result.properties.todoList.type).toBe('ARRAY');
        expect(todoItems?.type).toBe('OBJECT');
        expect(todoItems?.properties.id.type).toBe('NUMBER');
        expect(todoItems?.properties.title.type).toBe('STRING');
        expect(todoItems?.properties.status.type).toBe('STRING');
    });

    describe('array items normalisation (issue #368)', () => {
        it('gives a bare array type without items a fallback items schema', () => {
            const result = convertSchema({ type: 'array' });

            expect(result.type).toBe('ARRAY');
            expect(result.items).toEqual({ type: 'STRING' });
        });

        it('handles a nested array-of-array with missing innermost items', () => {
            // Reproduces "properties[where].items.items: missing field" from the Google API.
            const result = convertSchema({
                type: 'object',
                properties: {
                    query: {
                        type: 'object',
                        properties: {
                            where: {
                                type: 'array',
                                items: { type: 'array' } // innermost items intentionally omitted
                            }
                        }
                    }
                }
            });

            const where = result.properties.query.properties.where;
            expect(where.type).toBe('ARRAY');
            expect(where.items?.type).toBe('ARRAY');
            expect(where.items?.items).toEqual({ type: 'STRING' }); // fallback, not missing
            assertGoogleSchemaValid(result);
        });

        it('normalizes a boolean items schema to an object', () => {
            // bypass sanitizeSchema's allowlist to hit cleanSchema directly
            const result = cleanSchema({ type: 'array', items: true }) as GoogleSchemaNode;
            expect(result.type).toBe('ARRAY');
            expect(typeof result.items).toBe('object'); // not left as boolean
            assertGoogleSchemaValid(result);
        });

        it('collapses tuple-form items to one representative schema', () => {
            const result = cleanSchema({
                type: 'array',
                items: [{ type: 'string' }, { type: 'object', properties: { x: { type: 'string' } } }]
            }) as GoogleSchemaNode;
            expect(result.type).toBe('ARRAY');
            expect(Array.isArray(result.items)).toBe(false); // single schema, not an array
            assertGoogleSchemaValid(result);
        });

        it('collapses tuple-form items containing boolean entries to an object schema', () => {
            const onlyBool = cleanSchema({ type: 'array', items: [true] }) as GoogleSchemaNode;
            expect(onlyBool.items).toEqual({ type: 'STRING' }); // [true] falls back to STRING
            assertGoogleSchemaValid(onlyBool);

            const mixed = cleanSchema({ type: 'array', items: [true, { type: 'number' }] }) as GoogleSchemaNode;
            expect(mixed.items).toEqual({ type: 'NUMBER' }); // [true, {type: "number"}] picks NUMBER
            assertGoogleSchemaValid(mixed);
        });

        it('keeps all prior real-world schemas valid under the Google schema invariant', () => {
            assertGoogleSchemaValid(convertSchema(manageTodoListSchema));
        });
    });
});
