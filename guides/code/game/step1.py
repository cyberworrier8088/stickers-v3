import asyncio
import pygame

pygame.init()
screen = pygame.display.set_mode((480, 640))
pygame.display.set_caption("Sticker catcher")
clock = pygame.time.Clock()


async def main():
    running = True
    while running:
        for event in pygame.event.get():
            if event.type == pygame.QUIT:
                running = False

        screen.fill((223, 227, 232))
        pygame.display.flip()

        clock.tick(60)
        await asyncio.sleep(0)


asyncio.run(main())
